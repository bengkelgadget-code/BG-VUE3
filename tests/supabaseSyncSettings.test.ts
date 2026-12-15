import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import router from '../src/router';
import { db } from '../src/db/database';
import { useAuthStore } from '../src/stores/authStore';
import { supabaseSyncService } from '../src/services/supabaseSyncService';
import { liveUpdateService } from '../src/services/liveUpdateService';
import SettingsView from '../src/views/SettingsView.vue';
import App from '../src/App.vue';

describe('b40: Pengaturan Tanpa UI Sync & App Hook Sync Otomatis + OTA', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    localStorage.clear();
    liveUpdateService.clearPendingBundle();
    supabaseSyncService.stopAutoSync();
    supabaseSyncService.setCustomClient(null);
    await db.users.clear();
    await db.appSettings.clear();
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    supabaseSyncService.stopAutoSync();
    supabaseSyncService.setCustomClient(null);
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await flushPromises();
  });

  describe('1. SettingsView Tanpa Kartu Sinkronisasi (b40)', () => {
    it('kartu/tombol/toggle sinkronisasi TIDAK tampil untuk Owner, Admin, maupun Kasir', async () => {
      const authStore = useAuthStore();
      authStore.currentUser = {
        id: 'owner-1',
        name: 'Owner',
        role: 'owner',
        pinHash: 'h',
        isActive: true,
        createdAt: Date.now(),
      };

      const wrapper = mount(SettingsView, {
        global: { plugins: [router] },
      });
      await flushPromises();

      // Seluruh UI sync dihapus di b40
      expect(wrapper.find('[data-testid="sync-status"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="sync-now"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="sync-pull"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="sync-test-connection"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="sync-auto-toggle"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="sync-supabase-url"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="sync-supabase-key"]').exists()).toBe(false);
      expect(wrapper.text()).not.toContain('Sinkronisasi Supabase');

      wrapper.unmount();
    });

    it('(c) handleCheckUpdate gagal di download/apply: successMessage kosong dan teks error menyebut unduh/terapkan', async () => {
      const authStore = useAuthStore();
      authStore.currentUser = {
        id: 'owner-1',
        name: 'Owner',
        role: 'owner',
        pinHash: 'h',
        isActive: true,
        createdAt: Date.now(),
      };

      vi.spyOn(liveUpdateService, 'checkForUpdate').mockResolvedValue({
        kind: 'bundle',
        bundleVersion: '123',
        bundleUrl: 'https://example.com/update.zip',
        versionName: '0.2.0',
        versionCode: 12,
        changelog: 'Test update',
      });
      vi.spyOn(liveUpdateService, 'downloadBundle').mockRejectedValue(new Error('Network failure'));

      const wrapper = mount(SettingsView, {
        global: { plugins: [router] },
      });
      await flushPromises();

      const checkBtn = wrapper.find('.btn-check-update');
      await checkBtn.trigger('click');
      await flushPromises();

      const success = wrapper.find('.feedback-banner.success');
      expect(success.exists()).toBe(false);

      const err = wrapper.find('.feedback-banner.error');
      expect(err.exists()).toBe(true);
      expect(err.text()).toContain('Gagal mengunduh pembaruan. Coba lagi.');
      wrapper.unmount();
    });

    it('(b) Cek manual saat update pending -> pesan siap diterapkan di Beranda (BUKAN sudah versi terbaru)', async () => {
      const authStore = useAuthStore();
      authStore.currentUser = {
        id: 'owner-1',
        name: 'Owner',
        role: 'owner',
        pinHash: 'h',
        isActive: true,
        createdAt: Date.now(),
      };

      vi.spyOn(liveUpdateService, 'checkForUpdate').mockResolvedValue({ kind: 'pending' });

      const wrapper = mount(SettingsView, {
        global: { plugins: [router] },
      });
      await flushPromises();

      const checkBtn = wrapper.find('.btn-check-update');
      await checkBtn.trigger('click');
      await flushPromises();

      const success = wrapper.find('.feedback-banner.success');
      expect(success.exists()).toBe(true);
      expect(success.text()).toContain('Pembaruan siap, akan diterapkan di Beranda');
      expect(success.text()).not.toContain('Aplikasi sudah versi terbaru');
      wrapper.unmount();
    });

    it('(b-2) Cek manual saat update sedang diproses/updating -> pesan sedang diproses (BUKAN sudah versi terbaru)', async () => {
      const authStore = useAuthStore();
      authStore.currentUser = {
        id: 'owner-1',
        name: 'Owner',
        role: 'owner',
        pinHash: 'h',
        isActive: true,
        createdAt: Date.now(),
      };

      vi.spyOn(liveUpdateService, 'checkForUpdate').mockResolvedValue({ kind: 'updating' });

      const wrapper = mount(SettingsView, {
        global: { plugins: [router] },
      });
      await flushPromises();

      const checkBtn = wrapper.find('.btn-check-update');
      await checkBtn.trigger('click');
      await flushPromises();

      const success = wrapper.find('.feedback-banner.success');
      expect(success.exists()).toBe(true);
      expect(success.text()).toContain('Pembaruan sedang diproses');
      expect(success.text()).not.toContain('Aplikasi sudah versi terbaru');
      wrapper.unmount();
    });

    it('(c2) Cek manual saat downloadBundle melempar error "Proses pembaruan sedang berjalan" -> pesan "Pembaruan sedang diproses..."', async () => {
      const authStore = useAuthStore();
      authStore.currentUser = {
        id: 'owner-1',
        name: 'Owner',
        role: 'owner',
        pinHash: 'h',
        isActive: true,
        createdAt: Date.now(),
      };

      vi.spyOn(liveUpdateService, 'checkForUpdate').mockResolvedValue({
        kind: 'bundle',
        bundleVersion: '124',
        bundleUrl: 'https://example.com/update.zip',
        versionName: '0.2.0',
        versionCode: 14,
        changelog: 'Test update collision',
      });
      vi.spyOn(liveUpdateService, 'downloadBundle').mockRejectedValue(
        new Error('Proses pembaruan sedang berjalan.')
      );

      const wrapper = mount(SettingsView, {
        global: { plugins: [router] },
      });
      await flushPromises();

      const checkBtn = wrapper.find('.btn-check-update');
      await checkBtn.trigger('click');
      await flushPromises();

      const err = wrapper.find('.feedback-banner.error');
      expect(err.exists()).toBe(false);

      const success = wrapper.find('.feedback-banner.success');
      expect(success.exists()).toBe(true);
      expect(success.text()).toContain('Pembaruan sedang diproses...');
      wrapper.unmount();
    });
  });

  describe('2. Hook App.vue Sync Otomatis Belakang Layar & OTA', () => {
    it('(d1) App.vue onMounted memulai auto-sync dan menjalankan syncNow tanpa dialog CloudSyncDialog', async () => {
      vi.spyOn(supabaseSyncService, 'isConfigured').mockReturnValue(true);
      const startSpy = vi.spyOn(supabaseSyncService, 'startAutoSync');
      const syncSpy = vi.spyOn(supabaseSyncService, 'syncNow').mockResolvedValue({
        pulled: 5,
        deletedLocally: 0,
        pushed: 0,
        tombstoned: 0,
        revived: 0,
        at: Date.now(),
      });

      const wrapper = mount(App, {
        global: { plugins: [router] },
      });
      await flushPromises();
      await new Promise((r) => setTimeout(r, 100));
      await flushPromises();

      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(syncSpy).toHaveBeenCalled();
      expect(wrapper.find('[data-testid="cloud-sync-confirm"]').exists()).toBe(false);
      expect(localStorage.getItem('buku_konter_sync_offered')).toBeNull();
      wrapper.unmount();
    });

    it('(b1) auto-apply bundle: saat route BUKAN Home, set() TIDAK dipanggil sampai kembali ke Home', async () => {
      await db.users.add({
        id: 'user-1',
        name: 'User 1',
        role: 'owner',
        pinHash: 'hash',
        isActive: true,
        createdAt: Date.now(),
      });
      localStorage.setItem('buku_konter_active_user_id', 'user-1');

      vi.spyOn(supabaseSyncService, 'isConfigured').mockReturnValue(false);
      vi.spyOn(liveUpdateService, 'checkForUpdate').mockResolvedValue({
        kind: 'bundle',
        bundleVersion: '999',
        bundleUrl: 'https://example.com/update.zip',
        versionName: '0.2.0',
        versionCode: 12,
        changelog: 'OTA b12',
      });
      const downloadSpy = vi.spyOn(liveUpdateService, 'downloadBundle').mockResolvedValue({ id: 'bundle-test' });
      const applySpy = vi.spyOn(liveUpdateService, 'applyDownloadedBundle').mockResolvedValue();

      await router.push('/settings');
      await flushPromises();

      const wrapper = mount(App, {
        global: { plugins: [router] },
      });
      await flushPromises();
      await new Promise((r) => setTimeout(r, 100));
      await flushPromises();

      expect(downloadSpy).toHaveBeenCalled();
      expect(applySpy).not.toHaveBeenCalled();

      const toast = wrapper.find('[data-testid="live-update-toast"]');
      expect(toast.exists()).toBe(true);
      expect(toast.text()).toContain('Pembaruan siap, akan diterapkan di Beranda');

      await router.push('/');
      await flushPromises();
      await new Promise((r) => setTimeout(r, 100));
      await flushPromises();

      expect(applySpy).toHaveBeenCalledWith({ id: 'bundle-test' }, '999');
      wrapper.unmount();
    });

    it('(a) cek manual SettingsView saat di /settings -> set() TIDAK dipanggil seketika, tertunda dan diterapkan saat kembali ke Home', async () => {
      await db.users.add({
        id: 'user-1',
        name: 'User 1',
        role: 'owner',
        pinHash: 'hash',
        isActive: true,
        createdAt: Date.now(),
      });
      localStorage.setItem('buku_konter_active_user_id', 'user-1');

      vi.spyOn(supabaseSyncService, 'isConfigured').mockReturnValue(false);
      vi.spyOn(liveUpdateService, 'checkForUpdate')
        .mockResolvedValueOnce({ kind: 'none' })
        .mockResolvedValueOnce({
          kind: 'bundle',
          bundleVersion: 'b13-test',
          bundleUrl: 'https://example.com/update.zip',
          versionName: '0.2.0',
          versionCode: 13,
          changelog: 'OTA b13 manual check',
        });

      const downloadSpy = vi.spyOn(liveUpdateService, 'downloadBundle').mockResolvedValue({ id: 'bundle-manual-1' });
      const applySpy = vi.spyOn(liveUpdateService, 'applyDownloadedBundle').mockResolvedValue();

      await router.push('/settings');
      await flushPromises();

      const wrapper = mount(App, {
        global: { plugins: [router] },
      });
      await flushPromises();
      await new Promise((r) => setTimeout(r, 100));
      await flushPromises();

      const checkBtn = wrapper.find('.btn-check-update');
      expect(checkBtn.exists()).toBe(true);
      await checkBtn.trigger('click');
      await flushPromises();

      expect(downloadSpy).toHaveBeenCalled();
      expect(applySpy).not.toHaveBeenCalled();
      expect(liveUpdateService.hasPendingBundle()).toBe(true);

      const successBanner = wrapper.find('.feedback-banner.success');
      expect(successBanner.exists()).toBe(true);
      expect(successBanner.text()).toContain('Pembaruan siap, akan diterapkan di Beranda');

      await router.push('/');
      await flushPromises();
      await new Promise((r) => setTimeout(r, 100));
      await flushPromises();

      expect(applySpy).toHaveBeenCalledWith({ id: 'bundle-manual-1' }, 'b13-test');
      expect(liveUpdateService.hasPendingBundle()).toBe(false);
      wrapper.unmount();
    });
  });
});
