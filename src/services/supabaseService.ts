import { supabase, SUPABASE_CONFIG, SUPABASE_SCHEMA_SQL, SUPABASE_STORAGE_SQL } from '../supabaseClient';
import { AppState } from '../types';
import { DEFAULT_INITIAL_STATE } from '../defaultData';

export interface SyncStatus {
  isConnected: boolean;
  isTableReady: boolean;
  isSyncing: boolean;
  lastSyncedAt: string | null;
  errorMessage: string | null;
}

const RECORD_ID = 'main_state';
const TABLE_NAME = 'tro_ly_chu_nhiem_data';

// Unique session ID per browser tab/instance to prevent self-echo overwrite loops
export const CLIENT_SESSION_ID =
  'client_' + Math.random().toString(36).substring(2, 9) + '_' + Date.now().toString(36);

// Helper to check verified user role from active browser session
export function getVerifiedSessionRole(): 'teacher' | 'student' | null {
  try {
    const raw = sessionStorage.getItem('scn_session_auth');
    if (raw) {
      const parsed = JSON.parse(raw);
      return parsed.role || null;
    }
  } catch (e) {}
  return null;
}


// ---------------------------------------------------------------------------
// Safe merge so a device holding OLD data can never wipe newer data saved by
// another device (e.g. a phone that was not refreshed removing a new month of
// grades entered on the laptop).
// Every list is merged by record id against the last cloud version this device
// has seen ("base"):
//  - records only in the cloud and NOT in base -> added on another device: kept
//  - records in base but no longer local       -> deleted here: stay deleted
//  - records in both                           -> this device's version wins
// ---------------------------------------------------------------------------
const MERGE_FIELDS = [
  'students',
  'attendance',
  'discipline',
  'notes',
  'boardNotices',
  'academicGrades',
  'academicAnnouncements',
  'academicBackups',
] as const;

let syncedBaseIds: Record<string, Set<string>> | null = null;
let syncedBaseTimestamp = 0;

// Record key: its id, or for records without id (e.g. honor announcements)
// class + school year + month
const keyOf = (item: any): string | null => {
  if (!item || typeof item !== 'object') return null;
  if (item.id != null) return String(item.id);
  if (item.month) return `${item.className || ''}|${item.schoolYear || ''}|${item.month}`;
  return null;
};

const idsOf = (arr: unknown): Set<string> => {
  const set = new Set<string>();
  if (Array.isArray(arr)) {
    arr.forEach((item: any) => {
      const k = keyOf(item);
      if (k) set.add(k);
    });
  }
  return set;
};

/** Call whenever this device adopts a cloud version (load/apply/save). */
export function rememberSyncedState(state: AppState | null | undefined) {
  if (!state) return;
  const base: Record<string, Set<string>> = {};
  MERGE_FIELDS.forEach((f) => {
    base[f] = idsOf((state as any)[f]);
  });
  syncedBaseIds = base;
  syncedBaseTimestamp = state._syncMeta?.timestamp || 0;
}

/** Records that exist in the cloud but were added on another device. */
function mergeRemoteAdditions(local: AppState, remote: AppState): { merged: AppState; added: number } {
  const merged: any = { ...local };
  let added = 0;
  MERGE_FIELDS.forEach((f) => {
    const remoteArr = (remote as any)[f];
    if (!Array.isArray(remoteArr)) return;
    const localArr: any[] = Array.isArray((local as any)[f]) ? (local as any)[f] : [];
    const localIds = idsOf(localArr);
    const baseIds = syncedBaseIds?.[f];
    const extra = remoteArr.filter((item: any) => {
      const id = keyOf(item);
      if (!id) return false;
      return !localIds.has(id) && !(baseIds && baseIds.has(id));
    });
    if (extra.length > 0) {
      merged[f] = [...localArr, ...extra];
      added += extra.length;
    }
  });
  return { merged: merged as AppState, added };
}

/** Adds to `current` any record of `incoming` it does not have yet. */
export function addMissingRecords(current: AppState, incoming: AppState): AppState {
  const next: any = { ...current };
  MERGE_FIELDS.forEach((f) => {
    const inc = (incoming as any)[f];
    if (!Array.isArray(inc)) return;
    const cur: any[] = Array.isArray((current as any)[f]) ? (current as any)[f] : [];
    const ids = idsOf(cur);
    const extra = inc.filter((item: any) => {
      const k = keyOf(item);
      return !!k && !ids.has(k);
    });
    if (extra.length > 0) next[f] = [...cur, ...extra];
  });
  return next as AppState;
}

export const supabaseService = {
  // Test connection and table existence
  async checkConnection(): Promise<{ isConnected: boolean; isTableReady: boolean; error?: string }> {
    // Never let the check hang: give up after 20s and report it
    const timeout = new Promise<{ isConnected: boolean; isTableReady: boolean; error?: string }>(
      (resolve) =>
        setTimeout(
          () =>
            resolve({
              isConnected: false,
              isTableReady: false,
              error: 'Quá thời gian chờ máy chủ Supabase phản hồi (20 giây). Đang tự thử lại...',
            }),
          20000
        )
    );
    return Promise.race([this._checkConnectionOnce(), timeout]);
  },

  async _checkConnectionOnce(): Promise<{ isConnected: boolean; isTableReady: boolean; error?: string }> {
    try {
      const { data, error } = await supabase
        .from(TABLE_NAME)
        .select('id')
        .eq('id', RECORD_ID)
        .abortSignal(AbortSignal.timeout(15000))
        .maybeSingle();

      if (error) {
        // Network failure (offline, timeout, blocked) is NOT a missing table
        const msg = `${error.message || ''} ${(error as any).details || ''}`;
        if (!error.code && /fetch|network|abort|timeout|timed out|load failed/i.test(msg)) {
          return {
            isConnected: false,
            isTableReady: false,
            error: 'Không thể kết nối đến máy chủ Supabase (mạng chậm hoặc bị chặn). Đang tự thử lại...',
          };
        }
        // Table doesn't exist or RLS policy issue
        return {
          isConnected: true,
          isTableReady: false,
          error: error.message || 'Bảng dữ liệu chưa được tạo trong Supabase.',
        };
      }

      return {
        isConnected: true,
        isTableReady: true,
      };
    } catch (err: any) {
      return {
        isConnected: false,
        isTableReady: false,
        error: err.message || 'Không thể kết nối đến máy chủ Supabase.',
      };
    }
  },

  // Fetch state from Supabase
  async loadState(): Promise<{ state: AppState | null; isTableReady: boolean; error?: string }> {
    try {
      const { data, error } = await supabase
        .from(TABLE_NAME)
        .select('data')
        .eq('id', RECORD_ID)
        .maybeSingle();

      if (error) {
        return { state: null, isTableReady: false, error: error.message };
      }

      if (data && data.data) {
        const rawState = data.data as AppState;
        const role = getVerifiedSessionRole();

        // If current session is a student, sanitize teacher password in memory
        if (role === 'student') {
          const sanitizedState: AppState = {
            ...rawState,
            config: {
              ...rawState.config,
              teacherPassword: '', // Protected: never exposed to student
            },
          };
          return { state: sanitizedState, isTableReady: true };
        }

        return { state: rawState, isTableReady: true };
      }

      return { state: null, isTableReady: true };
    } catch (err: any) {
      return { state: null, isTableReady: false, error: err.message };
    }
  },

  // Save state to Supabase - strictly rejects student sessions, guarantees fast direct upsert
  async saveState(
    state: AppState
  ): Promise<{ success: boolean; error?: string; mergedState?: AppState; addedFromCloud?: number }> {
    const currentRole = getVerifiedSessionRole();
    if (currentRole === 'student') {
      console.warn('Blocked unauthorized write attempt from student session to Supabase.');
      return {
        success: false,
        error: 'Tài khoản Học sinh chỉ có quyền xem thông tin (Read-Only). Tuyệt đối không được phép ghi hoặc sửa đổi dữ liệu trên Supabase.',
      };
    }

    try {
      // Before overwriting the cloud, check whether another device saved in the
      // meantime; if so, keep the records it added instead of wiping them.
      let stateToSave = state;
      let addedFromCloud = 0;
      const { data: metaRow, error: metaError } = await supabase
        .from(TABLE_NAME)
        .select('meta:data->_syncMeta')
        .eq('id', RECORD_ID)
        .maybeSingle();
      if (metaError) {
        return { success: false, error: metaError.message };
      }
      const remoteMeta = (metaRow as any)?.meta as AppState['_syncMeta'] | undefined;
      const remoteTs = remoteMeta?.timestamp || 0;
      if (remoteTs && remoteTs !== syncedBaseTimestamp && remoteMeta?.clientId !== CLIENT_SESSION_ID) {
        const { data: fullRow, error: fullError } = await supabase
          .from(TABLE_NAME)
          .select('data')
          .eq('id', RECORD_ID)
          .maybeSingle();
        if (fullError) {
          return { success: false, error: fullError.message };
        }
        const remoteState = (fullRow as any)?.data as AppState | undefined;
        if (remoteState) {
          const res = mergeRemoteAdditions(state, remoteState);
          stateToSave = res.merged;
          addedFromCloud = res.added;
        }
      }

      // Attach sync metadata to identify writer and avoid echo loops
      const payloadWithMeta = {
        ...stateToSave,
        _syncMeta: {
          clientId: CLIENT_SESSION_ID,
          timestamp: Date.now(),
        },
      };

      const { error } = await supabase.from(TABLE_NAME).upsert(
        {
          id: RECORD_ID,
          data: payloadWithMeta,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'id' }
      );

      if (error) {
        return { success: false, error: error.message };
      }

      rememberSyncedState(payloadWithMeta as AppState);
      return addedFromCloud > 0
        ? { success: true, mergedState: payloadWithMeta as AppState, addedFromCloud }
        : { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  },

  // Backup academic grades specifically to Supabase
  async createAcademicBackup(
    backup: import('../types').AcademicGradeBackup
  ): Promise<{ success: boolean; error?: string }> {
    const currentRole = getVerifiedSessionRole();
    if (currentRole === 'student') {
      return {
        success: false,
        error: 'Tài khoản Học sinh không có quyền tạo bản sao lưu trên Supabase.',
      };
    }

    try {
      const { error } = await supabase.from(TABLE_NAME).upsert(
        {
          id: backup.id,
          data: backup,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'id' }
      );

      if (error) {
        return { success: false, error: error.message };
      }
      return { success: true };
    } catch (err: any) {
      return {
        success: false,
        error: err.message || 'Lỗi không xác định khi sao lưu lên Supabase.',
      };
    }
  },

  // Perform safe deletion with prerequisite backup on Supabase
  async deleteMonthlyAcademicGrades(
    backup: import('../types').AcademicGradeBackup,
    updatedState: AppState,
    onProgress?: (step: 'backing_up' | 'deleting') => void
  ): Promise<{ success: boolean; error?: string }> {
    try {
      // 1. Mandatory prerequisite: Backup MUST succeed first
      onProgress?.('backing_up');
      const backupRes = await this.createAcademicBackup(backup);
      if (!backupRes.success) {
        return {
          success: false,
          error: `Không thể tạo bản sao lưu trên Supabase: ${backupRes.error}. Đã dừng thao tác xóa để bảo vệ dữ liệu.`,
        };
      }

      // 2. Save updated state atomically to Supabase
      onProgress?.('deleting');
      const saveRes = await this.saveState(updatedState);
      if (!saveRes.success) {
        return {
          success: false,
          error: `Lỗi khi cập nhật dữ liệu sau xóa lên Supabase: ${saveRes.error}.`,
        };
      }

      return { success: true };
    } catch (err: any) {
      return {
        success: false,
        error: err.message || 'Lỗi khi xóa bảng điểm trên Supabase.',
      };
    }
  },

  // Storage Bucket check
  async checkStorageBucket(bucketName = 'board_videos'): Promise<{ isReady: boolean; error?: string }> {
    try {
      const { data, error } = await supabase.storage.getBucket(bucketName);
      if (error || !data) {
        // Try creating bucket if allowed
        const { error: createErr } = await supabase.storage.createBucket(bucketName, {
          public: true,
          fileSizeLimit: 104857600, // 100MB
        });
        if (createErr) {
          return { isReady: false, error: error?.message || createErr.message };
        }
        return { isReady: true };
      }
      return { isReady: true };
    } catch (err: any) {
      return { isReady: false, error: err?.message || 'Không thể kiểm tra bucket Supabase Storage' };
    }
  },

  // Upload Board Video to Supabase Storage with real-time byte progress
  async uploadBoardVideo(
    file: File,
    onProgress?: (percent: number) => void
  ): Promise<{
    success: boolean;
    url?: string;
    path?: string;
    name: string;
    size: number;
    error?: string;
  }> {
    const currentRole = getVerifiedSessionRole();
    if (currentRole === 'student') {
      return {
        success: false,
        name: file.name,
        size: file.size,
        error: 'Tài khoản Học sinh không có quyền tải video lên Bảng tin.',
      };
    }

    const bucketName = 'board_videos';

    if (!SUPABASE_CONFIG.url || !SUPABASE_CONFIG.key) {
      return {
        success: false,
        name: file.name,
        size: file.size,
        error:
          'Ứng dụng chưa được cấu hình địa chỉ Supabase. Vui lòng kết nối Supabase hoặc chọn tùy chọn "Dán đường dẫn video".',
      };
    }

    // Sanitize file name: remove accents, spaces, special chars
    const cleanName = file.name
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9._-]/g, '_');
    const timestamp = Date.now();
    const randomSuffix = Math.random().toString(36).substring(2, 7);
    const filePath = `notices/${timestamp}_${randomSuffix}_${cleanName}`;

    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      const uploadUrl = `${SUPABASE_CONFIG.url}/storage/v1/object/${bucketName}/${filePath}`;

      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && onProgress) {
          const percent = Math.min(99, Math.round((event.loaded / event.total) * 100));
          onProgress(percent);
        }
      };

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress?.(100);
          const publicUrl = `${SUPABASE_CONFIG.url}/storage/v1/object/public/${bucketName}/${filePath}`;
          resolve({
            success: true,
            url: publicUrl,
            path: filePath,
            name: file.name,
            size: file.size,
          });
        } else {
          let errorMsg = `Tải lên thất bại (Mã lỗi ${xhr.status})`;
          try {
            const res = JSON.parse(xhr.responseText);
            if (res.message) {
              errorMsg = res.message;
            } else if (res.error) {
              errorMsg = res.error;
            }
          } catch (e) {}

          const lower = errorMsg.toLowerCase();
          if (xhr.status === 404 || lower.includes('bucket not found') || lower.includes('not found')) {
            errorMsg = `Chưa tạo bucket '${bucketName}' trên Supabase Storage. Vui lòng vào Cài đặt Supabase > Sao chép mã SQL Storage và chạy trong Supabase SQL Editor.`;
          } else if (
            xhr.status === 403 ||
            lower.includes('row-level security') ||
            lower.includes('policy') ||
            lower.includes('security violation')
          ) {
            errorMsg = `Lỗi phân quyền RLS Supabase Storage cho bucket '${bucketName}'. Vui lòng cấp quyền xem và tải tệp (RLS Policy) bằng mã SQL Storage.`;
          } else if (xhr.status === 413 || lower.includes('payload too large') || lower.includes('exceeded')) {
            errorMsg = `Dung lượng tệp (${(file.size / (1024 * 1024)).toFixed(1)}MB) vượt quá giới hạn cho phép của Supabase (tối đa 100MB).`;
          }

          resolve({
            success: false,
            name: file.name,
            size: file.size,
            error: errorMsg,
          });
        }
      };

      xhr.onerror = () => {
        resolve({
          success: false,
          name: file.name,
          size: file.size,
          error:
            'Lỗi kết nối mạng khi tải video lên máy chủ Supabase. Vui lòng kiểm tra lại đường truyền internet và thử lại.',
        });
      };

      xhr.open('POST', uploadUrl);
      xhr.setRequestHeader('apikey', SUPABASE_CONFIG.key);
      xhr.setRequestHeader('Authorization', `Bearer ${SUPABASE_CONFIG.key}`);
      xhr.setRequestHeader('x-upsert', 'true');
      xhr.setRequestHeader('Content-Type', file.type || 'video/mp4');
      xhr.send(file);
    });
  },

  // Delete Board Video from Supabase Storage
  async deleteBoardVideo(storagePath: string): Promise<{ success: boolean; error?: string }> {
    if (!storagePath) return { success: true };
    const currentRole = getVerifiedSessionRole();
    if (currentRole === 'student') {
      return {
        success: false,
        error: 'Tài khoản Học sinh không có quyền xóa tệp video trên hệ thống.',
      };
    }
    try {
      const { error } = await supabase.storage.from('board_videos').remove([storagePath]);
      if (error) return { success: false, error: error.message };
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Lỗi khi xóa video khỏi Storage' };
    }
  },

  // Subscribe to real-time changes
  subscribe(onRemoteUpdate: (remoteState: AppState) => void) {
    const channel = supabase
      .channel('tro_ly_chu_nhiem_sync')
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: TABLE_NAME,
          filter: `id=eq.${RECORD_ID}`,
        },
        async (payload: any) => {
          let remoteData = payload?.new?.data;
          if (!remoteData) {
            // Large rows (>~1MB) arrive without their data in Realtime:
            // fetch the latest state instead of ignoring the change.
            if (payload?.new?.id && payload.new.id !== RECORD_ID) return;
            const { state } = await this.loadState();
            if (!state) return;
            remoteData = state;
          }

          // CRITICAL: Ignore updates broadcast by our own tab/session!
          // This stops race conditions, infinite loops, and reverting newly edited data.
          if (remoteData._syncMeta?.clientId === CLIENT_SESSION_ID) {
            return;
          }

          onRemoteUpdate(remoteData as AppState);
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  },
};
