import { STORAGE_KEYS } from '../config/appConfig';
import { readJson, removeKey, writeJson, type StorageResult } from './storage';

/**
 * 이 기기의 기록·진행 중 상담이 어느 계정의 것인지 표시하고, 계정이 바뀌면 이전 계정의 것을 보관 키로 옮깁니다.
 * - 소유자 표시: 마지막으로 이 저장소를 쓴 계정 id. 비회원이 쓴 저장소는 표시가 없습니다(빈 값).
 * - 비회원 → 로그인: 기기의 기록은 그 계정의 것이 됩니다(기존 동작 유지).
 * - 계정 A → 계정 B: A 의 기록·초안은 삭제하지 않고 A 이름의 보관 키로 옮기며, B 는 빈 상태(또는 B 의 보관분)로 시작합니다.
 *   A 가 다시 로그인하면 보관분이 되살아납니다.
 * - 로그아웃(비회원으로 돌아감)에서는 아무것도 옮기지 않습니다. 기기의 기록이 남는다는 기존 안내를 따릅니다.
 */

const OWNER_KEY = 'tarot-counsel.owner.v1';
const archiveKey = (owner: string, kind: 'records' | 'draft') => `tarot-counsel.archive.${owner}.${kind}.v1`;
const deletedKey = (owner: string) => `tarot-counsel.deleted.${owner}.v1`;

const isString = (v: unknown): v is string => typeof v === 'string';
const isArray = (v: unknown): v is unknown[] => Array.isArray(v);
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * 계정이 정해진 시점(인증 초기화 직후)에, 기록·초안을 읽기 전에 호출합니다. 여러 번 불러도 안전합니다.
 * 성공하면 true. 보관·복원에 실패하면 false 이며, 이때 호출한 쪽은 기록·초안을 읽거나 동기화하지 말고 다시 시도하게 해야 합니다.
 * 순서: 이전 계정 보관(성공 확인) → 기기 저장소 비우기 → 소유자 표시 → 이 계정 보관분 되살리기(성공 확인 뒤 보관본 삭제).
 * 어느 단계에서 멈춰도 보관본이 유일한 사본이 되는 순간이 없고, 다시 호출하면 이어서 마칩니다.
 */
export function reconcileOwner(userId: string | null): boolean {
  if (!userId) return true;
  const owner = readJson(OWNER_KEY, isString) ?? '';

  if (owner !== userId) {
    if (owner !== '') {
      // 다른 계정의 것: 먼저 보관 키에 안전하게 쓰고 나서 비웁니다.
      const liveRecords = readJson(STORAGE_KEYS.records, isArray);
      const liveDraft = readJson(STORAGE_KEYS.draft, isObject);
      if (liveRecords && !writeJson(archiveKey(owner, 'records'), liveRecords).ok) return false;
      if (liveDraft && !writeJson(archiveKey(owner, 'draft'), liveDraft).ok) return false;
      if (!removeKey(STORAGE_KEYS.records).ok || !removeKey(STORAGE_KEYS.draft).ok) return false;
    }
    if (!writeJson(OWNER_KEY, userId).ok) return false;
  }

  // 이 계정의 보관분 되살리기 (비회원 기록을 이어받은 경우에는 합침). 쓰기가 성공한 뒤에만 보관본을 지웁니다.
  const savedRecords = readJson(archiveKey(userId, 'records'), isArray);
  if (savedRecords) {
    const live = readJson(STORAGE_KEYS.records, isArray) ?? [];
    const ids = new Set(live.map((r) => (isObject(r) ? r.id : undefined)));
    const merged = [...live, ...savedRecords.filter((r) => !(isObject(r) && ids.has(r.id)))];
    if (!writeJson(STORAGE_KEYS.records, merged).ok) return false;
    removeKey(archiveKey(userId, 'records'));
  }
  const savedDraft = readJson(archiveKey(userId, 'draft'), isObject);
  if (savedDraft) {
    if (!readJson(STORAGE_KEYS.draft, isObject) && !writeJson(STORAGE_KEYS.draft, savedDraft).ok) return false;
    removeKey(archiveKey(userId, 'draft'));
  }
  return true;
}

/**
 * 삭제 표식: at = 이 기기에서 지운 시각(서버 삭제도 이 시각으로 보냄), done = 서버 삭제가 이미 성공함.
 * 표식은 늦게 도착한 오래된 조회 결과가 기록을 되살리지 못하게 막다가, 삭제 뒤에 시작한 전체 동기화가 끝나면 지웁니다.
 */
export interface DeletedMark {
  at: string;
  done?: boolean;
}
export type DeletedMap = Record<string, DeletedMark>;

/** 이 기기에서 지운 기록 id → 표식. 계정별로 저장합니다. (예전 형식: 시각 문자열만 저장된 값도 읽습니다.) */
export function loadDeleted(userId: string): DeletedMap {
  const raw = readJson(deletedKey(userId), isObject) ?? {};
  const out: DeletedMap = {};
  for (const [id, v] of Object.entries(raw)) {
    if (typeof v === 'string') out[id] = { at: v };
    else if (isObject(v) && typeof v.at === 'string') out[id] = { at: v.at, ...(v.done === true ? { done: true } : {}) };
  }
  return out;
}

export function saveDeleted(userId: string, deleted: DeletedMap): StorageResult {
  return Object.keys(deleted).length === 0 ? removeKey(deletedKey(userId)) : writeJson(deletedKey(userId), deleted);
}
