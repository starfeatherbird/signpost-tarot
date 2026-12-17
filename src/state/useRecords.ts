import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ConsultationRecord } from '../domain/types';
import { APP_NAME } from '../config/appConfig';
import {
  buildExport,
  clearAllRecords,
  countUnsynced,
  mergeRecords,
  mergeRemote,
  parseImportWithSkipped,
  deleteRecord as deleteFrom,
  loadRecords,
  patchRecord,
  saveRecords,
  updateMemo as updateMemoIn,
  upsertRecord,
} from '../services/records';
import { loadDeleted, saveDeleted } from '../services/ownership';
import { createRemoteRecordStore, type RemoteRecordStore } from '../services/recordsRemote';
import type { StorageResult } from '../services/storage';
import { supabase } from '../services/supabase';

type UpsertDraft = Parameters<typeof upsertRecord>[1];

/** 로그아웃 전 확인 결과. safe: 전부 계정에 올라감 / unsynced: 올라가지 않은 기록(또는 서버에 반영되지 않은 삭제)이 남음 / unknown: 서버에 확인하지 못함 */
export type LogoutCheck =
  | { status: 'safe' }
  | { status: 'unsynced'; records: number; deletions: number }
  | { status: 'unknown'; records: number };

export type SyncState = 'off' | 'syncing' | 'synced' | 'error';

export interface SyncStatus {
  state: SyncState;
  /** 마지막으로 서버와 맞춘 시각 (ISO) */
  lastSyncAt: string | null;
  error: string | null;
  /** 서버에서 읽을 수 없어 건너뛴 기록 수 (손상된 행) */
  skipped?: number;
}

/**
 * 기록 목록 상태 + 저장소 연동 훅.
 * - 기기(localStorage)가 기본 저장소이고, 로그인하면(userId) 서버 표와도 맞춥니다.
 * - 서버 반영은 기기 저장 뒤에 이어서 하며, 실패해도 기기 저장은 유효하고 상태(syncStatus)로만 알립니다.
 * - 계정이 바뀌면 App 이 이 훅을 새로 마운트합니다(계정별 key). 이전 계정의 진행 중 동기화는 마운트가 풀리면 결과를 반영하지 않습니다.
 * - 이 기기에서 지운 기록은 서버 삭제가 확인될 때까지 계정별 삭제 표식으로 남겨, 동기화 때 되살리지 않고 재시도합니다.
 * 모든 쓰기 함수는 StorageResult 를 돌려주므로 화면에서 실패를 정직하게 알릴 수 있습니다.
 */
export function useRecords(userId: string | null = null) {
  const [records, setRecords] = useState<ConsultationRecord[]>(() => loadRecords());
  const [syncStatus, setSyncStatus] = useState<SyncStatus>({ state: 'off', lastSyncAt: null, error: null });
  const remote = useMemo<RemoteRecordStore | null>(() => (supabase && userId ? createRemoteRecordStore(supabase, userId) : null), [userId]);
  // 최신 목록을 비동기 동기화 안에서 읽기 위한 참조
  const latest = useRef(records);
  latest.current = records;
  // 이 훅이 마운트돼 있는 동안만 true. 계정이 바뀌어 언마운트된 뒤 도착하는 이전 계정의 응답을 무시하는 데 씁니다.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /** 삭제 표식 기록/해제 (로그인한 계정에서만). 저장에 실패하면 실패를 돌려줍니다. */
  const markDeleted = useCallback(
    (ids: string[]): StorageResult => {
      if (!userId || ids.length === 0) return { ok: true };
      const now = new Date().toISOString();
      const map = loadDeleted(userId);
      for (const id of ids) map[id] = { at: now };
      return saveDeleted(userId, map);
    },
    [userId],
  );
  const unmarkDeleted = useCallback(
    (ids: string[]) => {
      if (!userId || ids.length === 0) return;
      const map = loadDeleted(userId);
      for (const id of ids) delete map[id];
      saveDeleted(userId, map);
    },
    [userId],
  );

  // 서버 쓰기와 전체 동기화는 한 줄로 차례대로 실행합니다 (저장 직후 삭제가 뒤늦은 업로드에 되살아나는 것 등을 막기 위함).
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const enqueue = useCallback(<T,>(work: () => Promise<T>): Promise<T> => {
    const run = chain.current.then(work, work);
    chain.current = run.catch(() => undefined);
    return run;
  }, []);

  const commit = useCallback((next: ConsultationRecord[]): StorageResult => {
    if (!alive.current) return { ok: false, reason: '계정이 바뀌어 저장하지 않았어요.' };
    const result = saveRecords(next);
    if (result.ok) {
      latest.current = next; // 렌더를 기다리지 않고 바로 최신으로 (이어지는 비동기 병합이 옛 목록을 쓰지 않게)
      setRecords(next);
    }
    return result;
  }, []);

  /**
   * 표식에 저장해 둔 원래 삭제 시각으로 서버에 삭제를 반영합니다. 아직 서버 삭제가 성공하지 않은 표식만 보냅니다.
   * 서버에서 삭제 표시된 id 는 done 으로 바꾸고(표식은 다음 전체 동기화까지 유지), 그 시각 뒤에 다른 기기가 고쳐서
   * 삭제하지 않은 id(또는 서버에 없는 id)는 표식만 정리합니다.
   */
  const deleteOnServer = useCallback(
    async (store: RemoteRecordStore, ids: string[]): Promise<void> => {
      if (!userId) return;
      const map = loadDeleted(userId);
      const items = ids.filter((id) => map[id] && !map[id].done).map((id) => ({ id, at: map[id].at }));
      if (items.length === 0) return;
      const affected = new Set(await store.softDeleteIfNotNewer(items));
      const next = loadDeleted(userId);
      for (const { id } of items) {
        if (!next[id]) continue;
        if (affected.has(id)) next[id] = { ...next[id], done: true };
        else delete next[id];
      }
      saveDeleted(userId, next);
    },
    [userId],
  );

  /** 서버 작업을 뒤에서 실행하고 결과만 상태에 남깁니다. */
  const pushRemote = useCallback(
    (work: (store: RemoteRecordStore) => Promise<unknown>) => {
      if (!remote) return;
      enqueue(() => work(remote))
        .then(() => { if (alive.current) setSyncStatus({ state: 'synced', lastSyncAt: new Date().toISOString(), error: null }); })
        .catch((err: unknown) => { if (alive.current) setSyncStatus((s) => ({ ...s, state: 'error', error: err instanceof Error ? err.message : '서버에 반영하지 못했어요.' })); });
    },
    [remote, enqueue],
  );

  /**
   * 서버와 전체를 맞춥니다: 못 보낸 삭제 재시도 → 전체 내려받기(끝까지) → 병합 → 기기 저장 → 기기 쪽이 새로운 것 올리기.
   * 삭제 표식은 "삭제가 서버에 반영된 뒤에 시작한" 내려받기가 끝나 병합까지 마친 다음에야 지웁니다.
   */
  const sync = useCallback(
    (): Promise<void> =>
      enqueue(async () => {
        if (!remote || !userId || !alive.current) return;
        setSyncStatus((s) => ({ ...s, state: 'syncing', error: null }));
        try {
          let pendingError: unknown = null;
          let confirmed: string[] = [];
          const pendingIds = Object.entries(loadDeleted(userId)).filter(([, m]) => !m.done).map(([id]) => id);
          if (pendingIds.length > 0) {
            try {
              await deleteOnServer(remote, pendingIds);
            } catch (err) {
              pendingError = err; // 표식은 남아 있으니 아래 병합에서 되살리지 않고, 다음 동기화에서 다시 시도합니다.
            }
          }
          // 서버 삭제가 이미 끝난 표식 — 이 조회는 그 삭제 뒤에 시작하므로, 병합이 끝나면 표식을 지워도 됩니다.
          confirmed = Object.entries(loadDeleted(userId)).filter(([, m]) => m.done).map(([id]) => id);
          const rows = await remote.fetchAll(); // 끝까지 못 읽으면 예외 → 병합·업로드 없이 종료
          if (!alive.current) return;
          const merged = mergeRemote(latest.current, rows, loadDeleted(userId));
          const saved = commit(merged.records);
          if (!saved.ok) throw new Error(saved.reason);
          await remote.upsert(merged.toUpload);
          unmarkDeleted(confirmed);
          if (pendingError) throw pendingError;
          if (alive.current) setSyncStatus({ state: 'synced', lastSyncAt: new Date().toISOString(), error: null, skipped: merged.skipped });
        } catch (err) {
          if (alive.current) setSyncStatus((s) => ({ ...s, state: 'error', error: err instanceof Error ? err.message : '서버와 맞추지 못했어요.' }));
        }
      }),
    [remote, userId, commit, unmarkDeleted, enqueue, deleteOnServer],
  );

  /**
   * 로그아웃 전 확인: 먼저 서버와 맞추고(못 올린 기록 올리기·삭제 재시도), 서버에서 다시 읽어 기기 기록이 모두 올라갔는지 대조합니다.
   * 서버에서 읽지 못하면 올라갔다고 말할 수 없으므로 unknown 입니다.
   */
  const checkBeforeLogout = useCallback(async (): Promise<LogoutCheck> => {
    if (!remote || !userId) return { status: 'safe' };
    try {
      await sync();
      const rows = await enqueue(() => remote.fetchAll());
      const records = countUnsynced(latest.current, rows);
      const deletions = Object.values(loadDeleted(userId)).filter((m) => !m.done).length;
      return records > 0 || deletions > 0 ? { status: 'unsynced', records, deletions } : { status: 'safe' };
    } catch {
      return { status: 'unknown', records: latest.current.length };
    }
  }, [remote, userId, sync, enqueue]);

  // 로그인/로그아웃 시: 로그인하면 한 번 맞추고, 로그아웃하면 동기화를 끕니다(기기 자료는 로그아웃 때 ownership 이 지움).
  useEffect(() => {
    if (!remote) {
      setSyncStatus({ state: 'off', lastSyncAt: null, error: null });
      return;
    }
    void sync();
  }, [remote, sync]);

  const save = useCallback(
    (draft: UpsertDraft): StorageResult & { record?: ConsultationRecord; isNew?: boolean } => {
      const { records: next, record, isNew } = upsertRecord(records, draft);
      const result = commit(next);
      if (result.ok) pushRemote((store) => store.upsert([record]));
      return result.ok ? { ok: true, record, isNew } : result;
    },
    [records, commit, pushRemote],
  );

  const updateMemo = useCallback(
    (id: string, memo: string) => {
      const next = updateMemoIn(records, id, memo);
      const result = commit(next);
      if (result.ok) pushRemote((store) => store.upsert(next.filter((r) => r.id === id)));
      return result;
    },
    [records, commit, pushRemote],
  );

  const update = useCallback(
    (id: string, patch: Parameters<typeof patchRecord>[2]) => {
      const next = patchRecord(records, id, patch);
      const result = commit(next);
      if (result.ok) pushRemote((store) => store.upsert(next.filter((r) => r.id === id)));
      return result;
    },
    [records, commit, pushRemote],
  );

  const remove = useCallback(
    (id: string) => {
      // 삭제 표식을 먼저 저장합니다. 저장하지 못하면 삭제를 하지 않고 실패로 알립니다(되살아날 수 있으므로).
      const marked = markDeleted([id]);
      if (!marked.ok) return marked;
      const result = commit(deleteFrom(records, id));
      if (!result.ok) {
        unmarkDeleted([id]);
        return result;
      }
      // 표식은 다음 전체 동기화가 서버 반영을 확인한 뒤 지웁니다.
      pushRemote((store) => deleteOnServer(store, [id]));
      return result;
    },
    [records, commit, pushRemote, markDeleted, unmarkDeleted, deleteOnServer],
  );

  /** 기록 전체를 JSON 문자열로 */
  const exportJson = useCallback(() => JSON.stringify(buildExport(records, APP_NAME), null, 2), [records]);

  /**
   * 파일 내용을 읽어 합칩니다. 형식 오류는 ok:false 로 알립니다.
   * - 병합은 실행 시점의 최신 기록(latest.current)으로 합니다 (파일 선택 중 동기화가 끝났어도 덮어쓰지 않음).
   * - 로그인 상태에서는 서버에서 삭제된 기록인지 확인한 뒤에 기기에 확정합니다. 확인에 실패하면 가져오기를 실패로 끝내고 기기는 바꾸지 않습니다.
   */
  const importFromText = useCallback(
    async (text: string): Promise<StorageResult & { added?: number; updated?: number; skipped?: number; deletedOnServer?: number }> => {
      let incoming;
      try {
        incoming = parseImportWithSkipped(text);
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : '기록 파일 형식이 아니에요.' };
      }
      if (!remote) {
        const merged = mergeRecords(latest.current, incoming.records);
        const result = commit(merged.records);
        return result.ok ? { ok: true, added: merged.added, updated: merged.updated, skipped: incoming.skipped } : result;
      }
      try {
        return await enqueue(async () => {
          if (!alive.current) return { ok: false as const, reason: '계정이 바뀌어 가져오지 않았어요.' };
          const candidates = mergeRecords(latest.current, incoming.records).changed;
          const serverRows = new Map((await remote.fetchByIds(candidates.map((r) => r.id))).map((row) => [row.id, row]));
          const deletedIds = new Set(candidates.filter((r) => serverRows.get(r.id)?.deleted_at).map((r) => r.id));
          const merged = mergeRecords(latest.current, incoming.records.filter((r) => !deletedIds.has(r.id)));
          const result = commit(merged.records);
          if (!result.ok) return result;
          // 서버가 더 최신인 행은 올리지 않습니다 (다음 동기화에서 서버 쪽이 기기에 반영됨).
          const safe = merged.changed.filter((r) => {
            const row = serverRows.get(r.id);
            return !row || !(Date.parse(row.updated_at) > Date.parse(r.updatedAt));
          });
          try {
            await remote.upsert(safe);
          } catch (err) {
            if (alive.current) setSyncStatus((st) => ({ ...st, state: 'error', error: err instanceof Error ? err.message : '서버에 반영하지 못했어요.' }));
          }
          return { ok: true as const, added: merged.added, updated: merged.updated, skipped: incoming.skipped, deletedOnServer: deletedIds.size };
        });
      } catch {
        return { ok: false, reason: '서버에서 삭제된 기록인지 확인하지 못해 가져오지 못했어요. 인터넷 연결을 확인하고 다시 시도해 주세요.' };
      }
    },
    [remote, commit, enqueue],
  );

  /** 이 기기가 알고 있는 기록만 지웁니다 (다른 기기에만 있는 기록은 건드리지 않음). */
  const clearAll = useCallback((): StorageResult => {
    const ids = records.map((r) => r.id);
    const marked = markDeleted(ids);
    if (!marked.ok) return marked;
    const result = clearAllRecords();
    if (!result.ok) {
      unmarkDeleted(ids);
      return result;
    }
    setRecords([]);
    pushRemote((store) => deleteOnServer(store, ids));
    return result;
  }, [records, pushRemote, markDeleted, unmarkDeleted, deleteOnServer]);

  return { records, save, updateMemo, update, remove, clearAll, exportJson, importFromText, sync, checkBeforeLogout, syncStatus, synced: !!remote };
}

export type RecordsApi = ReturnType<typeof useRecords>;
