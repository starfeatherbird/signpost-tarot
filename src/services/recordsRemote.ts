import type { SupabaseClient } from '@supabase/supabase-js';
import type { ConsultationRecord } from '../domain/types';

/**
 * 로그인한 사용자의 기록을 서버 표(tarot_records)에 넣고 꺼냅니다.
 * 표는 본인 행만 읽고 쓸 수 있는 정책(RLS)으로 보호되며, 삭제는 행을 지우지 않고 deleted_at 을 찍어
 * 다른 기기가 지운 기록을 되살리지 않게 합니다. (supabase/sql/records.sql)
 */
export interface RemoteRecordRow {
  id: string;
  consultation_id: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  data: unknown;
}

export interface RemoteRecordStore {
  fetchAll(): Promise<RemoteRecordRow[]>;
  upsert(records: ConsultationRecord[]): Promise<void>;
  /** 지운 시각(at)으로 삭제 표시. 서버 행이 at 보다 나중에 수정됐으면 건드리지 않고, 실제로 삭제 표시한 id 만 돌려줍니다. */
  softDeleteIfNotNewer(items: { id: string; at: string }[]): Promise<string[]>;
  /** 가져오기 사전 확인용: 해당 id 의 서버 행 */
  fetchByIds(ids: string[]): Promise<RemoteRecordRow[]>;
}

const TABLE = 'tarot_records';
const PAGE_SIZE = 500; // 서버 응답 행 제한(기본 1000)보다 작게

export function createRemoteRecordStore(client: SupabaseClient, userId: string): RemoteRecordStore {
  const fail = (what: string, message: string) => new Error(`${what}: ${message}`);
  return {
    async fetchAll() {
      // id 로 안정 정렬해 페이지 단위로 끝까지 읽습니다. 중간에 실패하면 예외를 던져 호출 쪽이 병합·업로드를 하지 않게 합니다.
      const all: RemoteRecordRow[] = [];
      for (let from = 0; ; from += PAGE_SIZE) {
        const { data, error } = await client
          .from(TABLE)
          .select('id, consultation_id, created_at, updated_at, deleted_at, data')
          .eq('user_id', userId)
          .order('id', { ascending: true })
          .range(from, from + PAGE_SIZE - 1);
        if (error) throw fail('기록을 불러오지 못했어요', error.message);
        const page = (data ?? []) as RemoteRecordRow[];
        all.push(...page);
        if (page.length < PAGE_SIZE) return all;
      }
    },
    async upsert(records) {
      if (records.length === 0) return;
      const rows = records.map((r) => ({
        id: r.id,
        user_id: userId,
        consultation_id: r.consultationId,
        created_at: r.createdAt,
        updated_at: r.updatedAt,
        deleted_at: null,
        data: r,
      }));
      const { error } = await client.from(TABLE).upsert(rows, { onConflict: 'id' });
      if (error) throw fail('기록을 올리지 못했어요', error.message);
    },
    async softDeleteIfNotNewer(items) {
      // 지운 시각(at)이 같은 것끼리 묶어 보냅니다. 서버 행이 그 시각보다 나중에 수정됐다면(다른 기기가 되살림) 건드리지 않습니다.
      const byAt = new Map<string, string[]>();
      for (const { id, at } of items) byAt.set(at, [...(byAt.get(at) ?? []), id]);
      const affected: string[] = [];
      for (const [at, ids] of byAt) {
        for (let i = 0; i < ids.length; i += 100) {
          const { data, error } = await client
            .from(TABLE)
            .update({ deleted_at: at, updated_at: at })
            .in('id', ids.slice(i, i + 100))
            .eq('user_id', userId)
            .lte('updated_at', at)
            .select('id');
          if (error) throw fail('삭제를 서버에 반영하지 못했어요', error.message);
          affected.push(...((data ?? []) as { id: string }[]).map((r) => r.id));
        }
      }
      return affected;
    },
    async fetchByIds(ids) {
      const rows: RemoteRecordRow[] = [];
      for (let i = 0; i < ids.length; i += 100) {
        const { data, error } = await client.from(TABLE).select('id, consultation_id, created_at, updated_at, deleted_at, data').eq('user_id', userId).in('id', ids.slice(i, i + 100));
        if (error) throw fail('서버의 기록을 확인하지 못했어요', error.message);
        rows.push(...((data ?? []) as RemoteRecordRow[]));
      }
      return rows;
    },
  };
}
