import type { LogoutCheck } from '../state/useRecords';

const LOGOUT_ERASE = '작성 중이던 상담도 함께 지워져요.';

/** 로그아웃 확인 창 안내문. 올라가지 않은 기록이 있으면 되찾을 수 없다고 분명히 알립니다. */
export function logoutDescription(check: LogoutCheck | null): string {
  if (!check || check.status === 'safe') return `로그아웃하면 이 기기에서는 기록이 지워지고, 다시 로그인하면 돌아와요. ${LOGOUT_ERASE}`;
  if (check.status === 'unknown') return `기록이 계정에 저장됐는지 확인하지 못했어요. 지금 로그아웃하면 이 기기의 기록 ${check.records}개가 지워지고, 계정에 없는 기록은 되찾을 수 없어요. ${LOGOUT_ERASE} 인터넷 연결을 확인하고 다시 시도할 수도 있어요.`;
  const parts: string[] = [];
  if (check.records > 0) parts.push(`아직 계정에 저장되지 않은 기록 ${check.records}개가 있어요.`);
  if (check.deletions > 0) parts.push(`서버에 반영되지 않은 삭제 ${check.deletions}건이 있어요.`);
  return `${parts.join(' ')} 지금 로그아웃하면 이 기기에서 지워져 되찾을 수 없어요. ${LOGOUT_ERASE} 먼저 '기록 다시 불러오기'로 맞추거나 파일로 저장해 둘 수도 있어요.`;
}
