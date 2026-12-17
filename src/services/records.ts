import { STORAGE_KEYS } from '../config/appConfig';
import type { ConsultationRecord } from '../domain/types';
import { POSITIONS } from '../data/positions';
import type { Answer, DeepReadingResult, ReadingResult } from '../domain/types';
import { readJson, writeJson, removeKey, type StorageResult } from './storage';

/**
 * 상담 기록 저장소. 지금은 localStorage 를 사용하지만,
 * 나중에 계정 동기화를 붙일 때 이 파일의 함수들만 서버 호출로 바꾸면 됩니다.
 */

const POSITION_IDS: string[] = POSITIONS.map((p) => p.id);

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** 답변 항목 검사. 틀린 항목은 버립니다. */
function cleanAnswers(v: unknown): Answer[] {
  if (!Array.isArray(v)) return [];
  const out: Answer[] = [];
  for (const a of v) {
    if (!isObj(a) || typeof a.questionId !== 'string') continue;
    if (a.value !== null && typeof a.value !== 'string') continue;
    out.push({
      questionId: a.questionId,
      questionText: typeof a.questionText === 'string' ? a.questionText : '',
      value: a.value as string | null,
      ...(Array.isArray(a.values) ? { values: strs(a.values) } : {}),
    });
  }
  return out;
}

/** 결과 객체 검사. 화면이 바로 쓰는 필수 필드가 없으면 null, 배열 필드는 비어 있어도 되게 채웁니다. */
function cleanResult<T extends ReadingResult>(v: unknown, deep: boolean): T | null {
  if (!isObj(v) || typeof v.priority !== 'string') return null;
  if (deep && typeof v.criteriaSummary !== 'string') return null;
  // 선택 필드는 타입이 맞을 때만 다시 만들어 넣습니다 (화면이 그대로 렌더링하는 값이라 객체가 섞이면 화면이 깨짐).
  const { stone, reflectionQuestion, recommendedOption, source, ...rest } = v;
  const src = isObj(source) && typeof source.provider === 'string' && typeof source.model === 'string' && typeof source.promptVersion === 'string'
    ? { provider: source.provider, model: source.model, promptVersion: source.promptVersion, ...(Array.isArray(source.fallbackFrom) ? { fallbackFrom: strs(source.fallbackFrom) } : {}) }
    : null;
  const base = {
    ...rest,
    ...(isObj(stone) && typeof stone.stoneId === 'string' && typeof stone.promise === 'string' ? { stone: { stoneId: stone.stoneId, promise: stone.promise } } : {}),
    ...(typeof reflectionQuestion === 'string' ? { reflectionQuestion } : {}),
    ...(typeof recommendedOption === 'string' ? { recommendedOption } : {}),
    ...(src ? { source: src } : {}),
    reasons: strs(v.reasons),
    alternatives: strs(v.alternatives),
    actions: strs(v.actions),
    notes: strs(v.notes),
    isSample: typeof v.isSample === 'boolean' ? v.isSample : false,
    generatedAt: typeof v.generatedAt === 'string' ? v.generatedAt : '',
    perspectives: (Array.isArray(v.perspectives) ? v.perspectives : []).filter(
      (p): p is Record<string, unknown> => isObj(p) && typeof p.cardId === 'string' && typeof p.text === 'string' && POSITION_IDS.includes(p.positionId as string),
    ),
  };
  if (!deep) return base as unknown as T;
  return {
    ...base,
    fitConditions: strs(v.fitConditions),
    executionSteps: strs(v.executionSteps),
    comparisons: (Array.isArray(v.comparisons) ? v.comparisons : [])
      .filter((c): c is Record<string, unknown> => isObj(c) && typeof c.option === 'string')
      .map((c) => ({ ...c, benefits: strs(c.benefits), burdens: strs(c.burdens) })),
    obstacles: (Array.isArray(v.obstacles) ? v.obstacles : []).filter(
      (o): o is Record<string, unknown> => isObj(o) && typeof o.obstacle === 'string' && typeof o.response === 'string',
    ),
  } as unknown as T;
}

/** 예전 형식(상품 구분 전) 기록도 읽을 수 있게 기본값을 채우고, 화면이 깨질 만한 기록은 null 로 거릅니다. */
function parseRecord(raw: unknown): ConsultationRecord | null {
  if (!isObj(raw)) return null;
  if (typeof raw.id !== 'string' || typeof raw.consultationId !== 'string' || typeof raw.createdAt !== 'string' || typeof raw.concern !== 'string') return null;
  // 날짜는 실제로 해석되는 값만 통과 (잘못된 값은 병합 비교와 서버 저장을 망가뜨림)
  if (!Number.isFinite(Date.parse(raw.createdAt))) return null;
  if (raw.updatedAt !== undefined && (typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt)))) return null;
  if (!Array.isArray(raw.answers) || !Array.isArray(raw.cards)) return null;
  const cards = raw.cards;
  if (!cards.every((c) => isObj(c) && typeof c.cardId === 'string' && POSITION_IDS.includes(c.positionId as string))) return null;
  const result = cleanResult<ReadingResult>(raw.result, false);
  const deepResult = cleanResult<DeepReadingResult>(raw.deepResult, true);
  if (!result && !deepResult) return null;
  return {
    id: raw.id,
    consultationId: raw.consultationId,
    createdAt: raw.createdAt,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : raw.createdAt,
    plan: raw.plan === 'deep' ? 'deep' : 'basic',
    concern: raw.concern,
    answers: cleanAnswers(raw.answers),
    deepAnswers: cleanAnswers(raw.deepAnswers),
    cards: cards as ConsultationRecord['cards'],
    supplement: typeof raw.supplement === 'string' ? raw.supplement : undefined,
    result,
    deepResult,
    followUps: (Array.isArray(raw.followUps) ? raw.followUps : []).filter(
      (f): f is ConsultationRecord['followUps'][number] => isObj(f) && typeof f.question === 'string' && typeof f.answer === 'string',
    ),
    actionChecks: strs(raw.actionChecks),
    isSample: typeof raw.isSample === 'boolean' ? raw.isSample : !!(result?.isSample || deepResult?.isSample),
    followUpMemo: typeof raw.followUpMemo === 'string' ? raw.followUpMemo : '',
  };
}

/** 목록에서 읽을 수 있는 기록만 남깁니다. skipped 는 걸러낸 개수. */
export function sanitizeRecords(list: unknown[]): { records: ConsultationRecord[]; skipped: number } {
  const records = list.map(parseRecord).filter((r): r is ConsultationRecord => r !== null);
  return { records, skipped: list.length - records.length };
}

export function loadRecords(): ConsultationRecord[] {
  const list = readJson(STORAGE_KEYS.records, (v): v is unknown[] => Array.isArray(v));
  if (!list) return [];
  // 목록 일부가 손상됐더라도 살릴 수 있는 항목은 살립니다.
  return sanitizeRecords(list).records;
}

export function saveRecords(records: ConsultationRecord[]): StorageResult {
  return writeJson(STORAGE_KEYS.records, records);
}

export type RecordDraft = Omit<ConsultationRecord, 'id' | 'createdAt' | 'updatedAt' | 'followUpMemo'>;

/**
 * consultationId 가 같은 기록이 있으면 갱신하고, 없으면 새로 추가합니다.
 * 저장 버튼을 여러 번 눌러도 같은 상담이 중복되지 않게 하는 핵심 규칙입니다.
 */
export function upsertRecord(
  records: ConsultationRecord[],
  draft: RecordDraft,
  now: string = new Date().toISOString(),
): { records: ConsultationRecord[]; record: ConsultationRecord; isNew: boolean } {
  const existing = records.find((r) => r.consultationId === draft.consultationId);
  if (existing) {
    const updated: ConsultationRecord = { ...existing, ...draft, updatedAt: now };
    return {
      records: records.map((r) => (r.id === existing.id ? updated : r)),
      record: updated,
      isNew: false,
    };
  }
  const created: ConsultationRecord = {
    ...draft,
    id: createId(),
    createdAt: now,
    updatedAt: now,
    followUpMemo: '',
  };
  return { records: [created, ...records], record: created, isNew: true };
}

export function updateMemo(records: ConsultationRecord[], id: string, memo: string): ConsultationRecord[] {
  const now = new Date().toISOString();
  return records.map((r) => (r.id === id ? { ...r, followUpMemo: memo, updatedAt: now } : r));
}

/** 기록의 일부 필드를 갱신합니다 (예: 행동 체크 상태). */
export function patchRecord(records: ConsultationRecord[], id: string, patch: Partial<Pick<ConsultationRecord, 'actionChecks' | 'followUpMemo'>>): ConsultationRecord[] {
  const now = new Date().toISOString();
  return records.map((r) => (r.id === id ? { ...r, ...patch, updatedAt: now } : r));
}

export function deleteRecord(records: ConsultationRecord[], id: string): ConsultationRecord[] {
  return records.filter((r) => r.id !== id);
}

export function clearAllRecords(): StorageResult {
  return removeKey(STORAGE_KEYS.records);
}

// ---- 내보내기 / 가져오기 (브라우저에만 있는 기록의 백업·이동용) ----

export const EXPORT_FORMAT = 1;

export interface RecordsExport {
  app: string;
  format: number;
  exportedAt: string;
  records: ConsultationRecord[];
}

export function buildExport(records: ConsultationRecord[], appName: string): RecordsExport {
  return { app: appName, format: EXPORT_FORMAT, exportedAt: new Date().toISOString(), records };
}

/** 내보낸 파일 내용을 기록 목록으로 읽습니다. 형식이 아니면 예외를 던집니다. skipped 는 읽을 수 없어 건너뛴 개수. */
export function parseImportWithSkipped(text: string): { records: ConsultationRecord[]; skipped: number } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('기록 파일 형식이 아니에요.');
  }
  const list = Array.isArray(value) ? value : (value as { records?: unknown })?.records;
  if (!Array.isArray(list)) throw new Error('기록 파일 형식이 아니에요.');
  const parsed = sanitizeRecords(list);
  if (parsed.records.length === 0) throw new Error('파일 안에 읽을 수 있는 기록이 없어요.');
  return parsed;
}

export function parseImport(text: string): ConsultationRecord[] {
  return parseImportWithSkipped(text).records;
}

/**
 * 가져온 기록을 기존 목록에 합칩니다. 같은 id 는 더 최근에 수정된 쪽을 남깁니다.
 */
export function mergeRecords(existing: ConsultationRecord[], incoming: ConsultationRecord[]): { records: ConsultationRecord[]; added: number; updated: number; changed: ConsultationRecord[] } {
  const byId = new Map(existing.map((r) => [r.id, r]));
  let added = 0;
  let updated = 0;
  const changed: ConsultationRecord[] = []; // 새로 들어왔거나 내용이 달라진 기록 (서버에는 이것만 보냅니다)
  // 같은 id 가 여러 번 들어오면 가장 새것 하나만 씁니다 (서버에 같은 행을 여러 번 올리지 않도록).
  const winners = new Map<string, ConsultationRecord>();
  for (const r of incoming) {
    const prev = winners.get(r.id);
    if (!prev || Date.parse(r.updatedAt) > Date.parse(prev.updatedAt)) winners.set(r.id, r);
  }
  for (const r of winners.values()) {
    const current = byId.get(r.id);
    if (!current) {
      byId.set(r.id, r);
      changed.push(r);
      added += 1;
    } else if (Date.parse(r.updatedAt) > Date.parse(current.updatedAt)) {
      byId.set(r.id, r);
      changed.push(r);
      updated += 1;
    }
  }
  const records = [...byId.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return { records, added, updated, changed };
}

// ---- 서버 동기화 병합 (로그인 시) ----

export interface RemoteRowLike {
  id: string;
  updated_at: string;
  deleted_at: string | null;
  data: unknown;
}

/**
 * 서버에서 받은 행과 기기의 기록을 합칩니다.
 * - 같은 id 는 더 최근에 수정된 쪽이 남습니다.
 * - 서버의 삭제 표시(deleted_at)가 기기 수정보다 최근이면 기기에서도 지웁니다. 기기 쪽이 더 최근이면 되살려 다시 올립니다.
 * - 기기에만 있거나 기기가 더 최근인 기록은 toUpload 로 돌려줘 서버에 올립니다.
 * - deleted 에 있는 id(이 기기에서 지웠지만 서버 반영이 확인되지 않은 것)는 서버에서 내려와도 되살리지 않습니다.
 */
export function mergeRemote(local: ConsultationRecord[], remote: RemoteRowLike[], deleted: Record<string, string | { at: string }> = {}): { records: ConsultationRecord[]; toUpload: ConsultationRecord[]; skipped: number } {
  const byId = new Map(local.filter((r) => !(r.id in deleted)).map((r) => [r.id, r]));
  const toUpload: ConsultationRecord[] = [];
  const seen = new Set<string>();
  let skipped = 0; // 읽을 수 없어 건너뛴 서버 행 수
  for (const row of remote) {
    seen.add(row.id);
    const tomb = deleted[row.id];
    // 삭제 표식이 있는 기록은 되살리지 않습니다. 단, 표식의 삭제 시각보다 나중에 다른 기기가 고쳐 올린 행은 새 수정으로 받아들입니다.
    if (tomb && (row.deleted_at || !(Date.parse(row.updated_at) > Date.parse(typeof tomb === 'string' ? tomb : tomb.at)))) continue;
    const mine = byId.get(row.id);
    const remoteTime = Date.parse(row.updated_at);
    if (row.deleted_at) {
      if (mine && Date.parse(mine.updatedAt) > Date.parse(row.deleted_at)) toUpload.push(mine); // 삭제 뒤에 기기에서 고침 → 되살림
      else byId.delete(row.id);
      continue;
    }
    const theirs = parseRecord(row.data);
    if (!theirs) { skipped += 1; continue; } // 읽을 수 없는 행은 건너뛰고 개수를 알립니다
    if (!mine) byId.set(row.id, theirs);
    else if (Date.parse(mine.updatedAt) > remoteTime) toUpload.push(mine);
    else if (remoteTime > Date.parse(mine.updatedAt)) byId.set(row.id, theirs);
  }
  for (const r of local) if (!seen.has(r.id) && !(r.id in deleted)) toUpload.push(r);
  const records = [...byId.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return { records, toUpload, skipped };
}

/**
 * 서버에서 막 내려받은 행(rows)과 비교해, 아직 계정에 올라가지 않은 기기 기록의 수를 셉니다.
 * 서버에 행이 없거나, 서버 행이 더 오래됐거나, 서버에서 삭제 표시된 기록이 해당합니다.
 */
export function countUnsynced(local: ConsultationRecord[], rows: Pick<RemoteRowLike, 'id' | 'updated_at' | 'deleted_at'>[]): number {
  const byId = new Map(rows.map((r) => [r.id, r]));
  return local.filter((r) => {
    const row = byId.get(r.id);
    return !row || !!row.deleted_at || Date.parse(row.updated_at) < Date.parse(r.updatedAt);
  }).length;
}

export function createId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
