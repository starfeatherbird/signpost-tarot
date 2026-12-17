import { useEffect, useState } from 'react';

interface Props {
  open: boolean;
  /** 고민 원문을 넣을지에 따라 실제로 보낼 글을 만듭니다. */
  build: (includeConcern: boolean) => string;
  /** 보낼 글이 정해져 '공유'를 눌렀을 때 */
  onShare: (text: string) => void;
  onClose: () => void;
}

/**
 * 공유 확인 시트. 바로 보내지 않고 고민 원문 포함 여부(기본 꺼짐)와 실제로 보낼 글을 보여 준 뒤 보냅니다.
 * 결과 화면과 기록 상세가 함께 씁니다.
 */
export function ShareDialog({ open, build, onShare, onClose }: Props) {
  const [includeConcern, setIncludeConcern] = useState(false);

  useEffect(() => {
    if (!open) return;
    setIncludeConcern(false); // 열 때마다 꺼진 상태로 시작
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;
  const text = build(includeConcern);

  return (
    <div className="dialog-backdrop" onClick={onClose}>
      <div className="dialog dialog--scroll" role="dialog" aria-modal="true" aria-labelledby="share-title" onClick={(e) => e.stopPropagation()}>
        <h2 id="share-title">결과 공유하기</h2>
        <label className="share-check">
          <input type="checkbox" checked={includeConcern} onChange={(e) => setIncludeConcern(e.target.checked)} />
          <span>고민 내용도 함께 보내기</span>
        </label>
        <div>
          <p className="share-preview-label" id="share-preview-label">보내질 글</p>
          <pre className="share-preview" tabIndex={0} aria-labelledby="share-preview-label">{text}</pre>
        </div>
        <div className="btn-stack">
          <button type="button" className="btn btn--primary btn--sub" onClick={() => onShare(text)}>공유</button>
          <button type="button" className="btn btn--secondary btn--sub" onClick={onClose}>취소</button>
        </div>
      </div>
    </div>
  );
}
