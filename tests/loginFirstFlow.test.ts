import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import router from '../src/router';
import { db } from '../src/db/database';
import { authService } from '../src/services/authService';
import { supabaseSyncService } from '../src/services/supabaseSyncService';
import LoginView from '../src/views/LoginView.vue';
import { AppError } from '../src/core/errors';
import { waitFor } from './helpers/testUtils';

/**
 * Alur login-awal (b21 & b40): halaman pertama adalah Login, bukan SetupOwner.
 * Di HP baru (user kosong), LoginView otomatis menarik data dari cloud di belakang layar
 * tanpa tombol Pulihkan Akun. Bila cloud kosong/offline, tetap tampil tautan Buat Akun.
 */
describe('Login Awal & Sync Otomatis Tanpa Tombol (b21 & b40)', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    await db.users.clear();
    localStorage.clear();
    supabaseSyncService.stopAutoSync();
    supabaseSyncService.setCustomClient(null);
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    supabaseSyncService.stopAutoSync();
    supabaseSyncService.setCustomClient(null);
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await flushPromises();
  });

  it('guard: tanpa user, buka / dialihkan ke Login (bukan SetupOwner)', async () => {
    await router.push('/');
    await router.isReady();
    expect(router.currentRoute.value.name).toBe('Login');
  });

  it('guard: tanpa user, buka /transactions dialihkan ke Login', async () => {
    await router.push('/transactions');
    await router.isReady();
    expect(router.currentRoute.value.name).toBe('Login');
  });

  it('guard: tanpa user, /login dan /setup-owner tetap boleh dibuka', async () => {
    await router.push('/login');
    await router.isReady();
    expect(router.currentRoute.value.name).toBe('Login');

    await router.push('/setup-owner');
    await router.isReady();
    expect(router.currentRoute.value.name).toBe('SetupOwner');
  });

  it('guard: bila sudah ada user, /setup-owner dialihkan ke Home', async () => {
    await authService.createOwner('Budi Owner', '123456');

    await router.push('/login');
    await router.isReady();

    await router.push('/setup-owner');
    await router.isReady();
    expect(router.currentRoute.value.name).toBe('Home');
  });

  it('LoginView: tanpa user dan cloud kosong, tidak ada tombol Pulihkan Akun, tampil tautan Buat Akun', async () => {
    vi.spyOn(supabaseSyncService, 'syncNow').mockResolvedValue({
      pulled: 0,
      deletedLocally: 0,
      pushed: 0,
      tombstoned: 0,
      revived: 0,
      at: Date.now(),
    });

    await router.push('/login');
    await router.isReady();

    const wrapper = mount(LoginView, {
      global: {
        plugins: [router],
      },
    });

    await waitFor(() => {
      expect(wrapper.find('[data-testid="link-create-account"]').exists()).toBe(true);
    });

    expect(router.currentRoute.value.name).toBe('Login');
    expect(wrapper.find('.login-form').exists()).toBe(false);
    // Tombol Pulihkan Akun dihapus di b40
    expect(wrapper.find('[data-testid="btn-restore-cloud"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="link-create-account"]').attributes('href')).toBe(
      '/setup-owner'
    );
    wrapper.unmount();
  });

  it('LoginView: HP baru -> tarik data cloud otomatis saat dibuka -> form login langsung muncul tanpa klik tombol', async () => {
    const syncSpy = vi.spyOn(supabaseSyncService, 'syncNow').mockImplementation(async () => {
      await db.users.add({
        id: 'owner-cloud',
        name: 'Budi Owner',
        role: 'owner',
        pinHash: await authService.hashPin('123456'),
        isActive: true,
        createdAt: Date.now(),
      });
      return { pulled: 1, deletedLocally: 0, pushed: 0, tombstoned: 0, revived: 0, at: Date.now() };
    });

    await router.push('/login');
    await router.isReady();

    const wrapper = mount(LoginView, {
      global: {
        plugins: [router],
      },
    });

    // Tidak ada tombol apa pun yang diklik -> form login langsung muncul dengan akun cloud
    await waitFor(() => {
      expect(wrapper.find('.login-form').exists()).toBe(true);
      expect(wrapper.html()).toContain('Budi Owner');
    });

    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-testid="btn-restore-cloud"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('LoginView: sync awal gagal (offline) -> tidak crash, tetap tampil tautan Buat Akun di Login', async () => {
    vi.spyOn(supabaseSyncService, 'syncNow').mockRejectedValue(
      new AppError('Gagal sinkronisasi: offline')
    );

    await router.push('/login');
    await router.isReady();

    const wrapper = mount(LoginView, {
      global: {
        plugins: [router],
      },
    });

    await waitFor(() => {
      expect(wrapper.find('[data-testid="link-create-account"]').exists()).toBe(true);
    });

    expect(wrapper.find('.login-form').exists()).toBe(false);
    expect(wrapper.find('[data-testid="btn-restore-cloud"]').exists()).toBe(false);
    expect(router.currentRoute.value.name).toBe('Login');
    wrapper.unmount();
  });
});
