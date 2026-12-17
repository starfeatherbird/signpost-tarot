import { App as CapApp } from '@capacitor/app';
import { useEffect, useReducer, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { Notice } from './components/Notice';
import { BottomNav, type Tab } from './components/BottomNav';
import { isNativeApp } from './services/native';
import { reconcileOwner } from './services/ownership';
import { APP_NAME } from './config/appConfig';
import { CounselScreen } from './screens/counsel/CounselScreen';
import { RecordsScreen, type RecordsNav } from './screens/records/RecordsScreen';
import { SpaceScreen } from './screens/space/SpaceScreen';
import { loadSession, persistSession, sessionReducer } from './state/session';
import { useAds } from './state/useAds';
import { useAuth, type AuthApi } from './state/useAuth';
import { usePurchases } from './state/usePurchases';
import { useRecords } from './state/useRecords';
import { useTheme } from './state/useTheme';

/**
 * 인증 초기화가 끝난 뒤에야 기록·상담 초안을 읽습니다. 계정이 바뀌면 key 가 달라져 아래 본체가 새로 마운트되므로,
 * 이전 계정의 화면 상태와 진행 중이던 동기화 응답이 새 계정에 섞이지 않습니다.
 */
export default function App() {
  const [tab, setTab] = useState<Tab>('counsel');
  const auth = useAuth();
  if (!auth.ready) return null;
  return <AppBody key={auth.user?.id ?? 'guest'} auth={auth} tab={tab} setTab={setTab} />;
}

type BodyProps = { auth: AuthApi; tab: Tab; setTab: Dispatch<SetStateAction<Tab>> };

function AppBody(props: BodyProps) {
  // 기록·초안을 읽기 전에, 이 기기 저장소가 다른 계정의 것이면 보관 키로 옮깁니다.
  // 옮기지 못하면(저장 공간 부족 등) 이전 계정의 기록이 보이거나 새 계정으로 올라가지 않도록 본체를 열지 않습니다.
  const userId = props.auth.user?.id ?? null;
  const [ownerOk, setOwnerOk] = useState(() => reconcileOwner(userId));
  if (!ownerOk) {
    return (
      <div className="app-shell">
        <main className="app-main" id="main">
          <div className="screen">
            <Notice kind="error" role="alert">이 기기의 저장 공간이 부족하거나 막혀 있어 이전 계정의 기록을 안전하게 보관하지 못했어요. 공간을 확보한 뒤 다시 시도해 주세요.</Notice>
            <button type="button" className="btn btn--primary btn--block" onClick={() => setOwnerOk(reconcileOwner(userId))}>다시 시도</button>
          </div>
        </main>
      </div>
    );
  }
  return <AppMain {...props} />;
}

function AppMain({ auth, tab, setTab }: BodyProps) {
  const [session, dispatch] = useReducer(sessionReducer, undefined, loadSession);
  const records = useRecords(auth.user?.id ?? null);
  const { theme, toggle: toggleTheme } = useTheme();
  const purchases = usePurchases(auth.user?.id ?? null); // 네이티브 앱의 인앱 결제 (웹에서는 꺼짐)
  useAds(tab, session.step, purchases.adFree); // 네이티브 앱의 하단 배너 (웹에서는 아무 일도 안 함)

  // 저장된 기록의 행동 체크가 바뀌면(기록장·동기화·가져오기) 같은 상담의 초안과 합칩니다. 기록 저장에 성공한 값만 여기에 옵니다.
  const savedRecord = records.records.find((r) => r.id === session.savedRecordId);
  const savedChecksKey = savedRecord ? [...savedRecord.actionChecks].sort().join('\u0000') : null;
  useEffect(() => {
    if (!savedRecord) return;
    dispatch({ type: 'syncActionChecks', consultationId: session.consultationId, recordChecks: savedRecord.actionChecks });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedChecksKey, session.savedRecordId, session.consultationId]);

  // 진행 중인 상담을 임시 보관해 새로고침 시 복구합니다.
  useEffect(() => {
    persistSession(session);
  }, [session]);

  useEffect(() => {
    document.title = APP_NAME;
  }, []);

  // 안드로이드 뒤로 가기: 다른 탭이면 상담실로, 상담실이면 앱을 뒤로 보냅니다(진행 중인 상담은 임시 보관됨).
  // 기록 상세의 저장하지 않은 메모 확인 통로. 기록장 탭이 열려 있을 때만 채워집니다.
  const recordsNav = useRef<RecordsNav | null>(null);
  const tabRef = useRef(tab);
  tabRef.current = tab;

  useEffect(() => {
    if (!isNativeApp) return;
    const handle = CapApp.addListener('backButton', () => {
      const current = tabRef.current;
      if (current === 'counsel') {
        void CapApp.minimizeApp();
        return;
      }
      // 기록 상세가 열려 있으면 먼저 목록으로(저장 안 한 메모가 있으면 확인).
      if (current === 'records' && recordsNav.current?.closeDetail()) return;
      const goCounsel = () => {
        window.scrollTo({ top: 0 });
        setTab('counsel');
      };
      if (!recordsNav.current?.guardLeave(goCounsel)) goCounsel();
    });
    return () => {
      handle.then((h) => h.remove());
    };
  }, []);

  // 상담실에서 특정 기록을 바로 열 때 사용. 탭을 바꿀 때마다 지워 다음 방문에는 목록부터 보이게 합니다.
  const [openRecordId, setOpenRecordId] = useState<string | null>(null);

  const changeTab = (next: Tab, recordId: string | null = null) => {
    setOpenRecordId(recordId);
    setTab(next);
    window.scrollTo({ top: 0 });
  };

  return (
    <div className="app-shell">
      <main className="app-main" id="main">
        {tab === 'counsel' && (
          <CounselScreen
            state={session}
            dispatch={dispatch}
            records={records}
            auth={auth}
            purchases={purchases}
            onOpenRecords={(id) => changeTab('records', id ?? null)}
            onOpenSpace={() => changeTab('space')}
          />
        )}
        {tab === 'records' && (
          <RecordsScreen records={records} initialId={openRecordId} onStartNew={() => changeTab('counsel')} navRef={recordsNav} />
        )}
        {tab === 'space' && <SpaceScreen records={records} auth={auth} purchases={purchases} theme={theme} onToggleTheme={toggleTheme} />}
      </main>
      <BottomNav
        current={tab}
        onChange={(next) => {
          if (next !== tab && recordsNav.current?.guardLeave(() => changeTab(next))) return;
          changeTab(next);
        }}
      />
    </div>
  );
}
