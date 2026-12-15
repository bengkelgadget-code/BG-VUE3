<template>
  <router-view />
  <!-- Toast Live Update Otomatis (ala Server Pulsa) -->
  <transition name="fade">
    <div
      v-if="liveUpdateToastMessage"
      class="app-toast-success feedback-banner info app-toast-secondary"
      data-testid="live-update-toast"
      style="background: #eff6ff; color: #1d4ed8; border-color: #bfdbfe;"
    >
      {{ liveUpdateToastMessage }}
    </div>
  </transition>
  <UpdateDialog
    v-if="availableUpdate"
    :update="availableUpdate"
    @dismiss="handleDismissUpdate"
  />
</template>

<script setup lang="ts">
import { ref, watch, onMounted, onUnmounted } from 'vue';
import { useRouter } from 'vue-router';
import { useSettingsStore } from './stores/settingsStore';
import { useAuthStore } from './stores/authStore';
import { authService } from './services/authService';
import { liveUpdateService, type ApkUpdate } from './services/liveUpdateService';
import { supabaseSyncService, remoteSyncRevision } from './services/supabaseSyncService';
import UpdateDialog from './components/UpdateDialog.vue';

const router = useRouter();
const settingsStore = useSettingsStore();
const authStore = useAuthStore();

const availableUpdate = ref<ApkUpdate | null>(null);
const liveUpdateToastMessage = ref('');

function isAtHome(): boolean {
  if (!router) return true;
  const current = router.currentRoute.value;
  return current.name === 'Home' || current.path === '/';
}

function isSafeToApply(): boolean {
  return isAtHome();
}

async function tryApplyPendingBundle() {
  if (!liveUpdateService.hasPendingBundle() || !isSafeToApply()) return;
  const pending = liveUpdateService.getPendingBundle();
  if (!pending) return;
  liveUpdateToastMessage.value = 'Memuat pembaruan...';
  try {
    await liveUpdateService.applyDownloadedBundle(pending.bundle, pending.version);
    liveUpdateService.setPendingBundle(null);
  } catch {
    liveUpdateService.clearPendingBundle();
    liveUpdateToastMessage.value = '';
  }
}

// Tunda reload bila route saat ini bukan Home (b12/b13)
watch(
  () => router?.currentRoute.value.path,
  () => {
    if (liveUpdateService.hasPendingBundle() && isSafeToApply()) {
      tryApplyPendingBundle();
    }
  }
);

// Perbarui state sesi & pengaturan saat data baru datang dari cloud
watch(remoteSyncRevision, async () => {
  await authService.refreshCurrentUser();
  await authStore.checkInit();
  await settingsStore.loadSettings();
});

function handleDismissUpdate() {
  if (availableUpdate.value?.forceUpdate) {
    return;
  }
  availableUpdate.value = null;
}

onMounted(async () => {
  await settingsStore.loadSettings();
  await authStore.checkInit();

  // 1. Jalankan sinkronisasi otomatis di belakang layar (b40 — tanpa dialog/tombol).
  if (supabaseSyncService.isConfigured()) {
    supabaseSyncService.startAutoSync();
    void supabaseSyncService.runBackgroundSync();
  }

  // 2. Pengecekan live update otomatis saat aplikasi dibuka (silent check ala Server Pulsa, Capgo).
  // Hanya berjalan di native; gagal/offline diabaikan diam-diam.
  try {
    const update = await liveUpdateService.checkForUpdate();
    if (update.kind === 'bundle') {
      liveUpdateToastMessage.value = 'Mengunduh pembaruan...';
      try {
        const bundle = await liveUpdateService.downloadBundle(update);
        if (isSafeToApply()) {
          liveUpdateToastMessage.value = 'Memuat pembaruan...';
          await liveUpdateService.applyDownloadedBundle(bundle, update.bundleVersion);
        } else {
          // Tunda reload jika sedang di luar Home (b12/b13)
          liveUpdateService.setPendingBundle({ bundle, version: update.bundleVersion });
          liveUpdateToastMessage.value = 'Pembaruan siap, akan diterapkan di Beranda.';
          setTimeout(() => {
            if (liveUpdateToastMessage.value.includes('Pembaruan siap')) {
              liveUpdateToastMessage.value = '';
            }
          }, 4000);
        }
      } catch {
        liveUpdateToastMessage.value = '';
      }
    } else if (update.kind === 'apk') {
      availableUpdate.value = update;
    }
  } catch {
    // Abaikan jika offline / koneksi gagal
  }
});

onUnmounted(() => {
  supabaseSyncService.stopAutoSync();
});
</script>

<style>
/* Global CSS variables & Plus Jakarta Sans are imported in theme.css */
@import './core/theme.css';

.app-toast-success {
  position: fixed;
  top: 16px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 10000;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.12);
  min-width: 280px;
  max-width: 90%;
  text-align: center;
}

.app-toast-secondary {
  top: 72px;
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.3s ease, transform 0.3s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
  transform: translate(-50%, -10px);
}
</style>
