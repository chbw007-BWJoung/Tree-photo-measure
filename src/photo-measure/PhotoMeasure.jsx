// ─────────────────────────────────────────────────────────────
//  사진으로 수목 측정 (수고·지하고·수관폭·흉고직경)
//  → Supabase tree_measurements 에 저장 → 기초현황조사표 '측정값 가져오기'로 반영
// ─────────────────────────────────────────────────────────────
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  LENSES, readExif, deviceName, focalPx, autoDetect, computeMeasures, breastRow, findTrunkEdges, rowForY, toPlane,
  snapEdge, poleDistance, breastPoint, leanClass, stemKeys, stemOf,
} from './core.js';
import { readQueue, writeQueue, flushQueue as flushRows, insertRow } from './queue.js';
import './PhotoMeasure.css';

// guide: 터치 안내 문구, snap: 자동 맞춤 방향('x' 좌우 경계 / 'y' 위아래 경계 / 없음)
const HANDLES = {
  top: { label: '꼭대기', color: '#ef4444', guide: '나무 꼭대기(가장 높은 잎 끝)를 터치하세요', snap: 'y', out: -1 },
  base: { label: '밑동', color: '#a855f7', guide: '밑동 — 줄기가 땅과 만나는 곳의 줄기 가운데를 터치하세요' },
  ax: { label: '줄기 축', color: '#14b8a6', guide: '줄기 기울기 — 밑동에서 2~3 m 위 줄기의 한가운데를 터치하세요. 곧은 나무는 건너뛰어도 됩니다' },
  poleB: { label: '기준자 아래', color: '#f472b6', guide: '기준자 아래 끝(땅에 닿은 곳)을 터치하세요' },
  poleT: { label: '기준자 위', color: '#f472b6', guide: '기준자 위 끝을 터치하세요' },
  cb: { label: '지하고', color: '#f59e0b', guide: '지하고 — 첫 번째 산 가지가 줄기에서 갈라지는 곳을 터치하세요' },
  cl: { label: '수관 좌', color: '#22c55e', guide: '수관(잎 덮인 부분) 왼쪽 끝을 터치하세요', snap: 'x', out: -1 },
  cr: { label: '수관 우', color: '#22c55e', guide: '수관 오른쪽 끝을 터치하세요', snap: 'x', out: 1 },
  dl: { label: '흉고 좌', color: '#38bdf8', guide: '파란 선(흉고 1.2 m)에서 줄기 왼쪽 가장자리를 터치하세요', snap: 'x' },
  dr: { label: '흉고 우', color: '#38bdf8', guide: '파란 선에서 줄기 오른쪽 가장자리를 터치하세요', snap: 'x' },
};
const ORDER = ['top', 'base', 'ax', 'cb', 'cl', 'cr', 'dl', 'dr'];
const ORDER_POLE = ['top', 'base', 'poleB', 'poleT', 'ax', 'cb', 'cl', 'cr', 'dl', 'dr'];
const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';
const MAX_STEMS = 5;
const STEM_COLORS = ['#38bdf8', '#f472b6', '#facc15', '#a3e635', '#fb923c'];
const isEdgeKey = (k) => /^d[lr]\d*$/.test(k || ''); // 흉고 좌우점 (줄기 번호 포함)
/** 점 정보 : 2번 줄기부터(ax2·dl2·dr2 …)는 이름·색을 만들어 씀 */
const hdef = (k) => {
  if (HANDLES[k]) return HANDLES[k];
  const n = stemOf(k);
  if (!n) return { label: k, color: '#fff' };
  const color = STEM_COLORS[(n - 1) % STEM_COLORS.length];
  if (k.startsWith('ax')) return { label: `줄기${n} 축`, color: '#14b8a6', guide: `줄기 ${n} — 밑동에서 2~3 m 위 이 줄기의 한가운데를 터치하세요. 곧으면 건너뛰어도 됩니다` };
  if (k.startsWith('dl')) return { label: `줄기${n} 좌`, color, guide: `줄기 ${n} — 파란 선(흉고 1.2 m)에서 이 줄기의 왼쪽 가장자리를 터치하세요`, snap: 'x' };
  return { label: `줄기${n} 우`, color, guide: `줄기 ${n} — 이 줄기의 오른쪽 가장자리를 터치하세요`, snap: 'x' };
};
const DEFAULT_SPECIES = ['은행나무', '왕벚나무', '느티나무', '이팝나무', '양버즘나무', '소나무', '메타세쿼이아', '회화나무', '단풍나무', '중국단풍', '팽나무', '벚나무', '스트로브잣나무', '배롱나무'];
const TABLE = 'tree_measurements';

const round = (v, d) => (v == null || !isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const fmt = (v, d) => (v == null || !isFinite(v) ? '–' : v.toFixed(d));
const getLS = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const setLS = (k, v) => { try { localStorage.setItem(k, v); } catch { /* 무시 */ } };
const presetF35 = (id) => LENSES.find((l) => l.id === id)?.f35;
/** 렌즈 선택값 → 35mm 환산 초점거리 */
const resolveF35 = (sel, mm, ph) => {
  if (sel === 'exif' && ph?.f35Exif) return ph.f35Exif;
  if (sel === 'custom') { const v = parseFloat(mm); return v > 5 && v < 400 ? v : null; }
  return presetF35(sel) || 24;
};
const isNetworkError = (err) => !navigator.onLine || /fetch|network|load failed|timed out/i.test(err?.message || '');

export default function PhotoMeasure({
  supabase,              // createClient(...) 로 만든 클라이언트 (필수)
  onClose,               // 닫기
  onSaved,               // (row) => void  저장 후 호출
  surveyUrl,             // 기초현황조사표 주소 (예: '../survey/index.html') — 있으면 '조사표 열기' 버튼 표시
  speciesList = DEFAULT_SPECIES,
  eyeHeight = 1.4,       // 촬영 높이(m) — 밑동 자동 추정에 사용
  bhHeight = 1.2,        // 흉고 높이(m)
  initialTreeNo,         // 다시 측정할 No. (지정하면 자동 제안 대신 사용)
  replace,               // 재측정 : { treeNo, species, prev:{height,dbh,crown_width,clear_length}, ids:[기존 id], queued:[{created_at,tree_no}] }
}) {
  // ── 입력값 ──
  const [step, setStep] = useState('setup');
  const [rep, setRep] = useState(replace || null);
  const startNo = replace?.treeNo ?? initialTreeNo;
  const [treeNo, setTreeNo] = useState(startNo ? String(startNo) : '');
  const [species, setSpecies] = useState(replace?.species || '');
  const [dist, setDist] = useState(() => localStorage.getItem('photoMeasure.dist') || '20');
  const [pitch, setPitch] = useState('0');
  const [surface, setSurface] = useState(false);
  const [usePole, setUsePole] = useState(false);
  const [poleLen, setPoleLen] = useState('2');
  const [lensSel, setLensSel] = useState(() => getLS('photoMeasure.lensSel', '24'));
  const [customMm, setCustomMm] = useState(() => getLS('photoMeasure.customMm', ''));
  const [showLens, setShowLens] = useState(false);
  const [photo, setPhoto] = useState(null); // { canvas, W, H, exif }
  const [pts, setPts] = useState(null);
  const [notes, setNotes] = useState([]);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(() => readQueue().length);
  const [savedNo, setSavedNo] = useState(null);
  const [selected, setSelected] = useState(null);
  const [placing, setPlacing] = useState(null);   // 지금 터치로 찍을 점 (null = 찍기 끝, 끌어서 조정)
  const [stemCount, setStemCount] = useState(1); // 쌍간·다간 줄기 수
  const [snapOn, setSnapOn] = useState(() => getLS('photoMeasure.snap', '1') === '1');

  const f35 = resolveF35(lensSel, customMm, photo) || 24;
  const f35Valid = resolveF35(lensSel, customMm, photo) !== null;
  const device = deviceName(photo?.exif);
  const f35Source = lensSel === 'exif' && photo?.f35Exif ? '사진 정보' : lensSel === 'custom' ? '직접 입력' : '선택값';

  // 렌즈 변경 : 기본값으로 기억하고, 초점 정보가 없는 기종이면 기종별로도 기억
  const changeLens = (sel, mm = customMm) => {
    setLensSel(sel); setCustomMm(mm);
    if (sel !== 'exif') { setLS('photoMeasure.lensSel', sel); setLS('photoMeasure.customMm', mm); }
    if (device && !photo?.f35Exif && sel !== 'exif') setLS('photoMeasure.f35:' + device, JSON.stringify({ sel, mm }));
  };

  const cvRef = useRef(null);
  const view = useRef({ s: 1, ox: 0, oy: 0 });
  const ptsRef = useRef(null);
  const drag = useRef(null);
  const pointers = useRef(new Map());
  const pinch = useRef(null);
  const raf = useRef(0);
  const camRef = useRef(null);
  const noTouched = useRef(!!startNo);
  const seqMode = useRef(false);   // 처음부터 차례로 찍는 중인지 (아니면 점 하나만 다시 찍기)
  const placingRef = useRef(null);

  const D = parseFloat(dist) || 0;
  const pitchDeg = parseFloat(pitch) || 0;
  const order = useMemo(() => {
    const o = [...(usePole ? ORDER_POLE : ORDER)];
    for (let n = 2; n <= stemCount; n++) { const k = stemKeys(n); o.push(k.ax, k.dl, k.dr); }
    return o;
  }, [usePole, stemCount]);
  // 기준자를 찍었으면 기준자로 계산한 거리를 화면 계산(흉고 1.2 m 선 등)에도 사용
  const poleD = useMemo(() => (photo && usePole ? poleDistance(pts, {
    W: photo.W, H: photo.H, f: focalPx(f35, photo.W, photo.H), pitch: pitchDeg,
  }, parseFloat(poleLen)) : null), [photo, usePole, pts, f35, pitchDeg, poleLen]);
  const cam = useMemo(() => (photo ? {
    W: photo.W, H: photo.H, f: focalPx(f35, photo.W, photo.H), pitch: pitchDeg, D: poleD || D || 20,
  } : null), [photo, f35, pitchDeg, D, poleD]);
  camRef.current = cam;
  ptsRef.current = pts;
  placingRef.current = placing;

  // 흉고 행에 흉고 좌우점을 고정
  // 줄기마다 흉고선(줄기를 따라 1.2 m) 높이에 좌우점을 고정
  const effPts = useCallback((p, c) => {
    if (!p || !c || !p.base) return p;
    const out = { ...p };
    for (let n = 1; n <= MAX_STEMS; n++) {
      const k = stemKeys(n);
      if (!p[k.dl] && !p[k.dr]) continue;
      const by = breastRow(p, c, bhHeight, k.ax);
      if (p[k.dl]) out[k.dl] = { x: p[k.dl].x, y: by };
      if (p[k.dr]) out[k.dr] = { x: p[k.dr].x, y: by };
    }
    return out;
  }, [bhHeight]);

  const measures = useMemo(() => {
    if (!pts || !cam || !Object.keys(pts).length) return null;
    return computeMeasures(effPts(pts, cam), {
      ...cam, D: D || 0, surface, poleLen: usePole ? parseFloat(poleLen) || 0 : 0, stems: stemCount,
    });
  }, [pts, cam, D, surface, usePole, poleLen, effPts, stemCount]);

  // ── 다음 No. 제안 (오늘 저장된 최대 No. + 1) & 대기열 전송 ──
  const flushQueue = useCallback(async () => {
    const { sent, left } = await flushRows(supabase, TABLE);
    setPending(left);
    if (sent) setMsg(`대기 중이던 ${sent}건을 저장했습니다.`);
  }, [supabase]);

  useEffect(() => {
    flushQueue();
    const on = () => flushQueue();
    window.addEventListener('online', on);
    (async () => {
      // 1) 폰에 기억한 오늘 마지막 No.·대기열로 바로 채움 (오프라인에서도 즉시)
      const today = new Date().toDateString();
      let last = {};
      try { last = JSON.parse(getLS('photoMeasure.lastNo', '{}')); } catch { /* 무시 */ }
      const local = Math.max(last.day === today ? last.no || 0 : 0, ...readQueue().map((r) => r.tree_no || 0));
      if (!noTouched.current) setTreeNo(String(local + 1));
      if (!supabase) return;
      // 2) 서버에서 오늘 최대 No. 확인 (5초 제한)
      try {
        const d0 = new Date(); d0.setHours(0, 0, 0, 0);
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 5000);
        const { data, error } = await supabase.from(TABLE).select('tree_no')
          .eq('archived', false).gte('created_at', d0.toISOString())
          .not('tree_no', 'is', null).order('tree_no', { ascending: false }).limit(1)
          .abortSignal(ctrl.signal);
        clearTimeout(timer);
        if (!error && !noTouched.current) setTreeNo(String(Math.max(data?.[0]?.tree_no || 0, local) + 1));
      } catch { /* 오프라인 : 폰에 기억한 값 유지 */ }
    })();
    return () => window.removeEventListener('online', on);
  }, [supabase, flushQueue]);

  // ── 사진 불러오기 ──
  const loadFile = async (file) => {
    if (!file) return;
    setMsg('사진을 불러오는 중…'); setBusy(true);
    try {
      const buf = await file.arrayBuffer();
      const exif = readExif(buf);
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.src = url;
      await img.decode();
      const W0 = img.naturalWidth, H0 = img.naturalHeight;
      // iOS 사파리 캔버스 한도(약 1,670만 화소) 안으로 축소
      const sc = Math.min(1, 4096 / Math.max(W0, H0), Math.sqrt(15e6 / (W0 * H0)));
      const W = Math.round(W0 * sc), H = Math.round(H0 * sc);
      const canvas = document.createElement('canvas');
      canvas.width = W; canvas.height = H;
      canvas.getContext('2d', { willReadFrequently: true }).drawImage(img, 0, 0, W, H);
      URL.revokeObjectURL(url);
      const fx = exif.focal35 && exif.focal35 > 5 && exif.focal35 < 400 ? exif.focal35 : null;
      const ph = { canvas, W, H, exif, f35Exif: fx };
      const dev = deviceName(exif);
      // 렌즈 결정 : 사진 정보 → 이 기종에 저장해 둔 값 → 마지막 선택값
      let sel = lensSel === 'exif' ? getLS('photoMeasure.lensSel', '24') : lensSel, mm = customMm;
      if (fx) sel = 'exif';
      else if (dev) {
        try { const m = JSON.parse(getLS('photoMeasure.f35:' + dev, 'null')); if (m?.sel) { sel = m.sel; mm = m.mm || ''; } } catch { /* 무시 */ }
      }
      setLensSel(sel); setCustomMm(mm);
      setShowLens(!fx);
      setPhoto(ph);
      setStep('measure');
      setSavedNo(null);
      startGuided();
      setMsg(fx ? '' : `사진에 초점거리 정보가 없습니다${dev ? ` (${dev})` : ''}. 아래 렌즈/초점거리를 확인하세요.`);
    } catch (e) {
      setMsg('사진을 열 수 없습니다. JPEG로 다시 시도해 주세요. (' + (e?.message || e) + ')');
    } finally { setBusy(false); }
  };

  // ── 자동 인식 ──
  const runDetect = (ph = photo, f35v = f35) => {
    if (!ph) return;
    const { canvas, W, H } = ph;
    const a = 600 / Math.max(W, H);
    const aw = Math.round(W * a), ah = Math.round(H * a);
    const ac = document.createElement('canvas');
    ac.width = aw; ac.height = ah;
    const actx = ac.getContext('2d', { willReadFrequently: true });
    actx.drawImage(canvas, 0, 0, aw, ah);
    const imgData = actx.getImageData(0, 0, aw, ah);
    const Dv = D || 20;
    const { pts: p, notes: nt } = autoDetect(imgData, { f: focalPx(f35v, aw, ah), D: Dv, pitch: pitchDeg, eye: eyeHeight });
    const k = W / aw;
    const full = {};
    for (const key of Object.keys(p)) full[key] = { x: p[key].x * k, y: p[key].y * k };

    // 흉고 경계는 원본 해상도에서 다시 찾기
    const c = { W, H, f: focalPx(f35v, W, H), pitch: pitchDeg, D: Dv };
    const by = breastRow(full, c, bhHeight);
    const pxPerM = c.f / Dv;
    const minH = Math.max(2, Math.round(0.03 * pxPerM)), maxH = Math.round(0.9 * pxPerM);
    const x0 = Math.max(0, Math.round(full.base.x - maxH - 3));
    const x1 = Math.min(W, Math.round(full.base.x + maxH + 3));
    const y0 = Math.max(0, Math.round(by) - 4);
    if (x1 - x0 > 4 && y0 + 9 <= H) {
      const strip = canvas.getContext('2d', { willReadFrequently: true }).getImageData(x0, y0, x1 - x0, 9);
      const e = findTrunkEdges(strip, full.base.x - x0, 4, minH, maxH);
      if (e) { full.dl.x = e[0] + x0; full.dr.x = e[1] + x0; }
    }
    // 기준자 초기 위치 : 줄기 오른쪽 0.6 m, 밑동~2 m
    const yb = toPlane(full.base, c).Y;
    full.poleB = { x: full.base.x + 0.6 * pxPerM, y: full.base.y };
    full.poleT = { x: full.base.x + 0.6 * pxPerM, y: rowForY(yb + (parseFloat(poleLen) || 2), c) };
    if (!usePole) { delete full.poleB; delete full.poleT; }
    setPts(full);
    setNotes(nt);
    seqMode.current = false;
    setPlacing(null);
    fitView(ph);
    setMsg('자동으로 놓은 점입니다. 틀린 점은 아래 점 이름을 눌러 다시 찍거나 끌어서 옮기세요.');
  };

  // ── 순서대로 터치하기 ──
  const startGuided = () => {
    setStemCount(1);
    setPts({});
    setNotes([]);
    setSelected(null);
    seqMode.current = true;
    setPlacing((usePole ? ORDER_POLE : ORDER)[0]);
  };
  // 점 하나만 다시 찍기
  const replacePoint = (key) => { seqMode.current = false; setSelected(key); setPlacing(key); };

  // ── 쌍간·다간 : 줄기 추가 / 빼기 ──
  const addStem = () => {
    if (stemCount >= MAX_STEMS) return;
    const n = stemCount + 1;
    setStemCount(n);
    seqMode.current = true;
    setSelected(null);
    setPlacing(stemKeys(n).ax);
    setMsg('');
  };
  const removeStem = () => {
    if (stemCount <= 1) return;
    const k = stemKeys(stemCount);
    const next = { ...ptsRef.current }; delete next[k.ax]; delete next[k.dl]; delete next[k.dr];
    ptsRef.current = next;
    setPts(next);
    setStemCount(stemCount - 1);
    setPlacing(null);
  };

  // 터치한 곳 주변의 경계에 맞춤 (방식 2)
  const snapPoint = (key, p) => {
    const axis = hdef(key).snap;
    if (!snapOn || !axis || !photo || !cam) return { p, snapped: false };
    const pxPerM = cam.f / cam.D;
    // 맞춤 범위 : 화면에서 손가락 오차(약 22 px)만큼, 단 실제 크기로도 제한 (흉고 ±12 cm, 그 외 ±60 cm)
    const limit = isEdgeKey(key) ? 0.12 * pxPerM : 0.6 * pxPerM;
    const R = Math.max(3, Math.min(22 / view.current.s, limit));
    const x0 = Math.max(0, Math.floor(p.x - R - 4)), y0 = Math.max(0, Math.floor(p.y - R - 4));
    const x1 = Math.min(photo.W, Math.ceil(p.x + R + 4)), y1 = Math.min(photo.H, Math.ceil(p.y + R + 4));
    if (x1 - x0 < 3 || y1 - y0 < 3) return { p, snapped: false };
    const img = photo.canvas.getContext('2d', { willReadFrequently: true }).getImageData(x0, y0, x1 - x0, y1 - y0);
    const r = snapEdge(img, p.x - x0, p.y - y0, R, axis, hdef(key).out || 0);
    if (!r) return { p, snapped: false };
    return { p: axis === 'x' ? { x: r.pos + x0, y: p.y } : { x: p.x, y: r.pos + y0 }, snapped: true };
  };

  const placePoint = (key, raw) => {
    let p = { x: Math.min(Math.max(raw.x, 0), photo.W), y: Math.min(Math.max(raw.y, 0), photo.H) };
    if (isEdgeKey(key) && ptsRef.current?.base) p.y = breastRow(ptsRef.current, camRef.current, bhHeight, stemKeys(stemOf(key)).ax);
    const sn = snapPoint(key, p);
    const next = { ...ptsRef.current, [key]: sn.p };
    ptsRef.current = next;
    setPts(next);
    setMsg(sn.snapped ? `${hdef(key).label}: 경계에 맞췄습니다` : '');
    if (seqMode.current) {
      const i = order.indexOf(key);
      const nxt = order.slice(i + 1).find((k) => !next[k]);
      if (nxt) { setPlacing(nxt); return; }
      seqMode.current = false;
      setPlacing(null);
      setSelected(null);
      fitView();
      setMsg('측정 완료 — 점을 끌어 미세 조정하거나, 아래 점 이름을 눌러 다시 찍을 수 있습니다.');
    } else { setPlacing(null); }
  };
  const prevStep = () => {
    const i = order.indexOf(placing);
    if (i <= 0) return;
    const prev = order[i - 1];
    const next = { ...ptsRef.current }; delete next[prev];
    setPts(next);
    seqMode.current = true;
    setPlacing(prev);
  };
  const skipStep = () => {
    if (!placing) return;
    if (!seqMode.current) { setPlacing(null); return; }
    const i = order.indexOf(placing);
    const nxt = order.slice(i + 1).find((k) => !ptsRef.current?.[k]);
    if (nxt) setPlacing(nxt);
    else { seqMode.current = false; setPlacing(null); fitView(); }
  };

  // 찍기 시작/끝에 아래 칸이 접히거나 펼쳐져 사진 영역 크기가 바뀌므로 다시 맞춤
  const wasPlacing = useRef(false);
  useEffect(() => {
    const now = !!placing;
    if (now !== wasPlacing.current && (!now || seqMode.current) && !isEdgeKey(placing)) {
      requestAnimationFrame(() => fitView());
    }
    wasPlacing.current = now;
  }, [placing]); // eslint-disable-line

  // 흉고 단계에서는 밑동 위 1.2 m 부분을 자동 확대 (줄기 폭이 화면에서 커지도록)
  useEffect(() => {
    if (!isEdgeKey(placing) || !cam || !ptsRef.current?.base) return;
    const cv = cvRef.current; if (!cv) return;
    const r = cv.getBoundingClientRect();
    const k = stemKeys(stemOf(placing));
    const bp = breastPoint(ptsRef.current, cam, bhHeight, k.ax);
    const by = bp.y;
    const pxPerM = cam.f / cam.D;
    const want = Math.min(6, r.width / (1.6 * pxPerM)); // 화면 폭 = 약 1.6 m
    if (view.current.s >= want * 0.95 && placing.startsWith('dr')) return;
    const cx = ptsRef.current[k.dl] ? ptsRef.current[k.dl].x + 0.15 * pxPerM : bp.x;
    view.current = { s: want, ox: r.width / 2 - cx * want, oy: r.height * 0.45 - by * want };
    schedule();
  }, [placing]); // eslint-disable-line

  // ── 화면 맞춤 / 그리기 ──
  const fitView = (ph = photo) => {
    const cv = cvRef.current;
    if (!cv || !ph) return;
    const r = cv.getBoundingClientRect();
    const s = Math.min(r.width / ph.W, r.height / ph.H) * 0.96;
    view.current = { s, ox: (r.width - ph.W * s) / 2, oy: (r.height - ph.H * s) / 2 };
    schedule();
  };

  const drawOverlay = (ctx, p, c, s, ox, oy, opts = {}) => {
    const S = (q) => ({ x: q.x * s + ox, y: q.y * s + oy });
    const lw = opts.scale || 1;
    ctx.lineWidth = 2 * lw;
    const line = (a, b, color, dash) => {
      const A = S(a), B = S(b);
      ctx.strokeStyle = color; ctx.setLineDash(dash ? [6 * lw, 5 * lw] : []);
      ctx.beginPath(); ctx.moveTo(A.x, A.y); ctx.lineTo(B.x, B.y); ctx.stroke();
    };
    const e = effPts(p, c);
    if (e.top && e.base) {
      line({ x: e.base.x, y: e.top.y }, e.base, '#ffffffaa', true);
      line(e.top, { x: e.base.x, y: e.top.y }, '#ef4444aa', true);
    }
    if (e.cl && e.cr) line(e.cl, e.cr, '#22c55e', false);
    if (e.cb) { const bx = e.base?.x ?? e.cb.x; line({ x: bx - 40 / s, y: e.cb.y }, { x: bx + 40 / s, y: e.cb.y }, '#f59e0b', false); }
    for (let n = 1; n <= stemCount; n++) {
      const k = stemKeys(n);
      const col = STEM_COLORS[(n - 1) % STEM_COLORS.length];
      // 줄기 축 (밑동 → 줄기 위쪽 중심, 기울기 표시)
      if (e.base && e[k.ax]) {
        const ex = { x: e.base.x + (e[k.ax].x - e.base.x) * 1.3, y: e.base.y + (e[k.ax].y - e.base.y) * 1.3 };
        line(e.base, ex, '#14b8a6', true);
      }
      // 흉고 안내선 : 줄기를 따라 1.2 m 지점 (밑동을 찍은 뒤 표시, 그 줄기를 찍는 단계에서는 진하게)
      if (e.base && (n === 1 || e[k.ax] || e[k.dl] || stemOf(opts.placing) === n)) {
        const bp = breastPoint(p, c, bhHeight, k.ax);
        const strong = isEdgeKey(opts.placing) && stemOf(opts.placing) === n;
        const half = (strong ? 1.2 : 0.6) * c.f / c.D;
        ctx.lineWidth = (strong ? 3 : 2) * lw;
        line({ x: bp.x - half, y: bp.y }, { x: bp.x + half, y: bp.y }, strong ? col : col + '66', true);
        ctx.lineWidth = 2 * lw;
      }
      if (e[k.dl] && e[k.dr]) line(e[k.dl], e[k.dr], col, false);
    }
    if (usePole && e.poleB && e.poleT) line(e.poleB, e.poleT, '#f472b6', false);
    ctx.setLineDash([]);
    const keys = order.filter((k) => e[k]);
    ctx.font = `${12 * lw}px system-ui, sans-serif`;
    for (const k of keys) {
      const q = S(e[k]);
      const active = opts.active === k;
      ctx.fillStyle = hdef(k).color;
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = (active ? 3 : 2) * lw;
      ctx.beginPath(); ctx.arc(q.x, q.y, (active ? 11 : 8) * lw, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.arc(q.x, q.y, 1.5 * lw, 0, Math.PI * 2); ctx.fillStyle = '#000'; ctx.fill();
      if (opts.labels !== false) {
        const t = hdef(k).label;
        const left = k === 'cl' || /^dl\d*$/.test(k);
        const tw = ctx.measureText(t).width;
        const tx = left ? q.x - 14 * lw - tw : q.x + 14 * lw;
        ctx.fillStyle = '#000a'; ctx.fillRect(tx - 3 * lw, q.y - 9 * lw, tw + 6 * lw, 17 * lw);
        ctx.fillStyle = '#fff'; ctx.fillText(t, tx, q.y + 4 * lw);
      }
    }
  };

  const draw = () => {
    raf.current = 0;
    const cv = cvRef.current, p = ptsRef.current, c = camRef.current;
    if (!cv || !photo) return;
    const dpr = window.devicePixelRatio || 1;
    const r = cv.getBoundingClientRect();
    if (cv.width !== Math.round(r.width * dpr) || cv.height !== Math.round(r.height * dpr)) {
      cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr);
    }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, r.width, r.height);
    const { s, ox, oy } = view.current;
    cv.dataset.view = `${s},${ox},${oy}`; // 현재 화면 배율·위치 (점검용)
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(photo.canvas, ox, oy, photo.W * s, photo.H * s);
    if (!p || !c) return;
    const act = drag.current?.key;
    const aim = drag.current?.aim;
    drawOverlay(ctx, p, c, s, ox, oy, { active: act, placing: placingRef.current });

    // 조준점 (터치로 찍는 중)
    if (aim) {
      const ak = drag.current.aimKey;
      const ap = { ...aim };
      if (isEdgeKey(ak) && p.base) ap.y = breastRow(p, c, bhHeight, stemKeys(stemOf(ak)).ax);
      const X = ap.x * s + ox, Y = ap.y * s + oy;
      ctx.strokeStyle = hdef(ak).color; ctx.lineWidth = 1.5; ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.moveTo(0, Y); ctx.lineTo(r.width, Y); ctx.moveTo(X, 0); ctx.lineTo(X, r.height); ctx.stroke();
      ctx.setLineDash([]);
      ctx.lineWidth = 2.5; ctx.beginPath(); ctx.arc(X, Y, 10, 0, Math.PI * 2); ctx.stroke();
    }

    // 돋보기 : 끌거나 조준하는 동안 손가락 반대편 위쪽에 확대
    if (act || aim) {
      const key = act || drag.current.aimKey;
      let e = act ? effPts(p, c)[act] : { ...aim };
      if (aim && isEdgeKey(key) && p.base) e = { x: e.x, y: breastRow(p, c, bhHeight, stemKeys(stemOf(key)).ax) };
      const R = 70, Z = Math.max(s * 4, 0.5);
      const fx = drag.current.sx;
      const lx = fx < r.width / 2 ? r.width - R - 12 : R + 12, ly = R + 12;
      ctx.save();
      ctx.beginPath(); ctx.arc(lx, ly, R, 0, Math.PI * 2); ctx.clip();
      ctx.fillStyle = '#000'; ctx.fillRect(lx - R, ly - R, 2 * R, 2 * R);
      ctx.drawImage(photo.canvas, lx - e.x * Z, ly - e.y * Z, photo.W * Z, photo.H * Z);
      drawOverlay(ctx, p, c, Z, lx - e.x * Z, ly - e.y * Z, { active: act, labels: false, placing: placingRef.current });
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(lx - R, ly); ctx.lineTo(lx + R, ly); ctx.moveTo(lx, ly - R); ctx.lineTo(lx, ly + R); ctx.stroke();
      ctx.restore();
      ctx.strokeStyle = hdef(key).color; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(lx, ly, R, 0, Math.PI * 2); ctx.stroke();
    }
  };
  const schedule = () => { if (!raf.current) raf.current = requestAnimationFrame(draw); };

  useEffect(() => { schedule(); });
  useEffect(() => { if (step === 'measure' && photo) fitView(photo); }, [step, photo]); // eslint-disable-line
  useEffect(() => {
    const on = () => fitView();
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  });

  // ── 터치 조작 : 점 끌기 / 이동 / 두 손가락 확대 ──
  const local = (ev) => { const r = cvRef.current.getBoundingClientRect(); return { x: ev.clientX - r.left, y: ev.clientY - r.top }; };
  const toImg = (q) => ({ x: (q.x - view.current.ox) / view.current.s, y: (q.y - view.current.oy) / view.current.s });

  const onDown = (ev) => {
    if (!ptsRef.current) return;
    ev.preventDefault();
    cvRef.current.setPointerCapture(ev.pointerId);
    const q = local(ev);
    pointers.current.set(ev.pointerId, q);
    if (pointers.current.size === 2) {
      drag.current = null; // 두 번째 손가락이 닿으면 조준 취소 → 확대·이동
      const [a, b] = [...pointers.current.values()];
      pinch.current = { d: Math.hypot(a.x - b.x, a.y - b.y), m: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, v: { ...view.current } };
      schedule(); return;
    }
    // 찍는 중 : 한 손가락 = 조준 (손을 떼면 그 자리에 점), 두 손가락 = 확대·이동
    if (placingRef.current) {
      const start = toImg(q);
      drag.current = { aim: start, aimStart: start, aimKey: placingRef.current, start: q, sx: q.x };
      schedule(); return;
    }
    const { s, ox, oy } = view.current;
    const e = effPts(ptsRef.current, camRef.current);
    let best = null, bd = 30;
    for (const k of order) {
      if (!e[k]) continue;
      const d = Math.hypot(e[k].x * s + ox - q.x, e[k].y * s + oy - q.y);
      if (d < bd) { bd = d; best = k; }
    }
    if (best) {
      drag.current = { key: best, start: q, orig: { ...ptsRef.current[best] }, sx: q.x };
      setSelected(best);
    } else drag.current = { pan: true, start: q, v: { ...view.current } };
    schedule();
  };

  const onMove = (ev) => {
    if (!pointers.current.has(ev.pointerId)) return;
    const q = local(ev);
    pointers.current.set(ev.pointerId, q);
    if (pinch.current && pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y), m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const P = pinch.current;
      const s = Math.min(Math.max(P.v.s * d / P.d, 0.02), 8);
      const ix = (P.m.x - P.v.ox) / P.v.s, iy = (P.m.y - P.v.oy) / P.v.s;
      view.current = { s, ox: m.x - ix * s, oy: m.y - iy * s };
      schedule(); return;
    }
    const g = drag.current;
    if (!g) return;
    if (g.aim) {
      // 처음 터치한 곳에서 손가락 이동량의 절반만큼 조준점 이동 → 미세 조정
      const k = 0.5 / view.current.s;
      g.aim = { x: g.aimStart.x + (q.x - g.start.x) * k, y: g.aimStart.y + (q.y - g.start.y) * k };
      g.sx = q.x;
      schedule(); return;
    }
    if (g.pan) {
      view.current = { ...g.v, ox: g.v.ox + q.x - g.start.x, oy: g.v.oy + q.y - g.start.y };
    } else {
      // 손가락 이동량의 0.5배로 움직여 미세 조정
      const k = 0.5 / view.current.s;
      const np = { x: g.orig.x + (q.x - g.start.x) * k, y: g.orig.y + (q.y - g.start.y) * k };
      np.x = Math.min(Math.max(np.x, 0), photo.W); np.y = Math.min(Math.max(np.y, 0), photo.H);
      g.sx = q.x;
      const next = { ...ptsRef.current, [g.key]: np };
      ptsRef.current = next;
      setPts(next);
    }
    schedule();
  };

  const onUp = (ev) => {
    const wasPinch = !!pinch.current;
    pointers.current.delete(ev.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    const g = drag.current;
    if (pointers.current.size === 0) {
      drag.current = null;
      // 조준 중에 손을 떼면 점 찍기 (두 손가락 확대 중이었다면 찍지 않음)
      if (g?.aim && !wasPinch && ev.type === 'pointerup' && placingRef.current === g.aimKey) placePoint(g.aimKey, g.aim);
    }
    schedule();
  };

  // 선택한 점을 화살표 버튼으로 1px씩 이동
  const nudge = (dx, dy) => {
    if (!selected || !pts?.[selected]) return;
    const p = pts[selected];
    setPts({ ...pts, [selected]: { x: p.x + dx, y: p.y + dy } });
  };

  // ── 저장 ──
  const save = async () => {
    if (!measures) return;
    if (!(D > 0) && measures.method !== 'pole') { setMsg('거리(m)를 입력하세요.'); return; }
    const row = {
      tree_no: parseInt(treeNo, 10) || null,
      species: species.trim() || null,
      height: round(measures.height, 2),
      clear_length: round(measures.clear, 2),
      dbh: round(measures.dbh, 1),
      crown_width: round(measures.crown, 2),
      // 쌍간·다간 : 줄기별 흉고직경 'x+x1' (숫자 칸 dbh에는 70 % 규칙 채택값)
      ...(measures.dbhText ? { dbh_text: measures.dbhText } : {}),
    };
    const bad = [];
    if (!(row.height > 0.3 && row.height < 80)) bad.push('수고');
    if (!(row.clear_length >= 0 && row.clear_length < row.height)) bad.push('지하고');
    if (!(row.crown_width > 0 && row.crown_width < 60)) bad.push('수관폭');
    if (!(row.dbh > 1 && row.dbh < 500)) bad.push('흉고직경');
    if (bad.length && !window.confirm(`${bad.join('·')} 값이 비정상적입니다. 그래도 저장할까요?`)) return;
    if (stemCount > 1 && !measures.stemsDone
      && !window.confirm(`줄기 ${stemCount}개 중 일부의 흉고를 찍지 않았습니다. 찍은 줄기(${measures.dbhText || '없음'})만 저장할까요?`)) return;

    setBusy(true); setMsg('저장 중…');
    try {
      if (!supabase) throw new Error('Supabase 클라이언트가 연결되지 않았습니다');
      const { error, droppedText } = await insertRow(supabase, TABLE, row);
      if (error) throw error;
      dropQueued();
      let text = `No.${row.tree_no ?? '–'} 저장 완료 — 조사표의 '📥 측정값 가져오기'에서 불러오세요.`;
      if (droppedText) text += ` (DB에 줄기별 기록 칸이 없어 ${row.dbh_text} 대신 채택값 ${row.dbh}cm만 저장했습니다 — supabase/add_dbh_text.sql 실행 필요)`;
      if (rep?.ids?.length) {
        // 재측정 : 새 기록 저장 후 기존 기록 삭제 → 같은 번호엔 최신 값 하나만 남음
        const { data: gone, error: de } = await supabase.from(TABLE).delete().in('id', rep.ids).select('id');
        text = (!de && gone?.length === rep.ids.length)
          ? `No.${row.tree_no} 재측정 저장 — 기존 기록을 대체했습니다. 조사표에 이미 가져왔다면 '기존 값 덮어쓰기'를 체크하고 다시 가져오세요.`
          : `No.${row.tree_no} 새 값은 저장했지만 기존 기록을 지우지 못했습니다(삭제 권한 확인: allow_delete.sql). 조사표는 최신 값을 사용합니다.`;
      }
      setMsg(text);
      afterSave(row);
    } catch (err) {
      if (!supabase || isNetworkError(err)) {
        // 측정 시각을 함께 보관 → 나중에 전송돼도 측정한 날짜로 기록됨
        dropQueued();
        const q = [...readQueue(), { ...row, created_at: new Date().toISOString(), ...(rep?.ids?.length ? { _replace: rep.ids } : {}) }];
        writeQueue(q); setPending(q.length);
        setMsg(`인터넷 연결이 없어 휴대폰에 보관했습니다 (대기 ${q.length}건). 연결되면 자동 전송됩니다.`);
        afterSave(row);
      } else setMsg('저장 실패: ' + (err?.message || err));
    } finally { setBusy(false); }
  };
  // 재측정 대상이 아직 전송 안 된(대기) 기록이면 대기열에서 뺌
  const dropQueued = () => {
    if (!rep?.queued?.length) return;
    writeQueue(readQueue().filter((q) => !rep.queued.some((k) => k.created_at === q.created_at && k.tree_no === q.tree_no)));
  };
  const afterSave = (row) => {
    setLS('photoMeasure.dist', dist);
    setSavedNo(row.tree_no ?? '–');
    onSaved?.(row);
    // 다음 No. = 오늘 가장 큰 번호 + 1 (재측정한 번호가 중간이어도 이어서 진행)
    let last = {};
    try { last = JSON.parse(getLS('photoMeasure.lastNo', '{}')); } catch { /* 무시 */ }
    const today = new Date().toDateString();
    const lastNo = last.day === today ? last.no || 0 : 0;
    const top = Math.max(lastNo, row.tree_no || 0);
    if (row.tree_no) setLS('photoMeasure.lastNo', JSON.stringify({ day: today, no: top }));
    if (top) { noTouched.current = false; setTreeNo(String(top + 1)); }
    setRep(null);
    setSpecies('');
    // 측정값 클리어 : 점·결과·사진을 지우고 다음 나무 입력 화면으로 (거리·렌즈·기울기 설정은 유지)
    seqMode.current = false;
    ptsRef.current = null;
    drag.current = null;
    setPlacing(null);
    setSelected(null);
    setPts(null);
    setNotes([]);
    setPhoto(null);
    setStemCount(1);
    setShowLens(false);
    setStep('setup');
  };

  // ── 측정 사진(표시 포함) 저장 ──
  const exportPhoto = async () => {
    if (!photo || !pts || !cam || !measures) return;
    const k = Math.min(1, 2048 / Math.max(photo.W, photo.H));
    const c = document.createElement('canvas');
    c.width = Math.round(photo.W * k); c.height = Math.round(photo.H * k);
    const ctx = c.getContext('2d');
    ctx.drawImage(photo.canvas, 0, 0, c.width, c.height);
    const sc = c.width / 700;
    drawOverlay(ctx, pts, cam, k, 0, 0, { scale: sc });
    const lines = [
      `No.${treeNo || '–'} ${species || ''}`.trim(),
      `수고 ${fmt(measures.height, 1)}m  지하고 ${fmt(measures.clear, 1)}m  수관폭 ${fmt(measures.crown, 1)}m  흉고 ${measures.dbhText || fmt(measures.dbh, 1)}cm`
        + (pts.ax ? `  줄기기울기 ${Math.abs(measures.lean).toFixed(1)}°${measures.lean >= 0 ? '우' : '좌'}` : ''),
      `${device ? device + ' · ' : ''}거리 ${fmt(measures.Dused, 2)}m · 초점 ${f35}mm(${f35Source}) · 기울기 ${pitchDeg}° · ${new Date().toLocaleString('ko-KR')}`,
    ];
    ctx.font = `${14 * sc}px system-ui, sans-serif`;
    const bh = (lines.length * 20 + 12) * sc;
    ctx.fillStyle = '#000b'; ctx.fillRect(0, c.height - bh, c.width, bh);
    ctx.fillStyle = '#fff';
    lines.forEach((t, i) => ctx.fillText(t, 10 * sc, c.height - bh + (22 + i * 20) * sc));
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.88));
    const file = new File([blob], `수목측정_No${treeNo || ''}_${Date.now()}.jpg`, { type: 'image/jpeg' });
    if (navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file] }); return; } catch { /* 취소 */ }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file); a.download = file.name; a.click();
  };

  const lensPicker = (
    <div className="pm-lens">
      <select value={lensSel === 'exif' && !photo?.f35Exif ? '24' : lensSel} onChange={(e) => changeLens(e.target.value)}>
        {photo?.f35Exif && <option value="exif">사진 정보 {photo.f35Exif}mm (자동)</option>}
        {LENSES.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
        <option value="custom">직접 입력 (mm)</option>
      </select>
      {lensSel === 'custom' && (
        <input inputMode="decimal" placeholder="예: 23" value={customMm} aria-label="35mm 환산 초점거리"
          className={f35Valid ? '' : 'pm-bad'} onChange={(e) => changeLens('custom', e.target.value)} />
      )}
    </div>
  );
  const lensHint = (
    <p className="pm-hint">
      📱 {device || '기종 정보 없음'} · 초점 {f35}mm ({f35Source})
      {!photo?.f35Exif && <><br />사진에 초점 정보가 없으면 휴대폰 사양표의 <b>35mm 환산 초점거리</b>를 직접 입력하세요. 기종별로 기억됩니다. 모르면 <b>기준자</b>를 쓰면 정확합니다.</>}
    </p>
  );

  // ── 화면 ──
  return (
    <div className="pm-root">
      <header className="pm-head">
        {step === 'measure'
          ? <button className="pm-btn" onClick={() => setStep('setup')}>‹ 설정</button>
          : <span />}
        <h1>📷 사진으로 측정</h1>
        <button className="pm-btn" onClick={onClose} aria-label="닫기">닫기</button>
      </header>

      {step === 'setup' && (
        <div className="pm-setup">
          {savedNo !== null && !photo && (
            <div className="pm-saved">
              ✅ {msg || `No.${savedNo ?? '–'} 저장 완료`}
              <div className="pm-saved-next">다음 나무: <b>No.{treeNo || '–'}</b> — 수종을 고르고 촬영하세요.</div>
              {surveyUrl && <a className="pm-btn" href={surveyUrl + (surveyUrl.includes('?') ? '&' : '?') + 'import=1'}>📋 기초조사표 열기</a>}
            </div>
          )}
          {rep && (
            <div className="pm-redo">
              🔁 <b>No.{rep.treeNo} 재측정</b> — 저장하면 기존 기록을 대체합니다.
              {rep.prev && <><br />기존: 수고 {fmt(rep.prev.height, 1)}m · 흉고 {rep.prev.dbh_text || fmt(rep.prev.dbh, 1)}cm · 수관폭 {fmt(rep.prev.crown_width, 1)}m · 지하고 {fmt(rep.prev.clear_length, 1)}m</>}
            </div>
          )}
          <div className="pm-grid">
            <label>No.<input inputMode="numeric" value={treeNo} disabled={!!rep} onChange={(e) => { noTouched.current = true; setTreeNo(e.target.value.replace(/\D/g, '')); }} /></label>
            <label>수종<input list="pm-species" value={species} onChange={(e) => setSpecies(e.target.value)} placeholder="선택 또는 입력" /></label>
            <datalist id="pm-species">{speciesList.map((s) => <option key={s} value={s} />)}</datalist>
            <label>줄기까지 수평거리 (m)<input inputMode="decimal" value={dist} onChange={(e) => setDist(e.target.value)} /></label>
            <label>렌즈 / 초점거리 (35mm 환산){lensPicker}</label>
            <label>카메라 기울기 (°, 위로 +)<input inputMode="decimal" value={pitch} onChange={(e) => setPitch(e.target.value)} /></label>
            <label className="pm-chk"><input type="checkbox" checked={surface} onChange={(e) => setSurface(e.target.checked)} /> 거리를 줄기 표면까지 쟀음</label>
            <label className="pm-chk"><input type="checkbox" checked={usePole} onChange={(e) => setUsePole(e.target.checked)} /> 기준자 사용 (거리 대신)</label>
            {usePole && <label>기준자 길이 (m)<input inputMode="decimal" value={poleLen} onChange={(e) => setPoleLen(e.target.value)} /></label>}
          </div>
          {photo && lensHint}
          <div className="pm-shoot">
            <label className="pm-btn pm-primary pm-big">
              📸 카메라로 촬영
              <input type="file" accept="image/*" capture="environment" hidden onChange={(e) => { loadFile(e.target.files[0]); e.target.value = ''; }} />
            </label>
            <label className="pm-btn pm-big">
              🖼 앨범에서 선택
              <input type="file" accept="image/*" hidden onChange={(e) => { loadFile(e.target.files[0]); e.target.value = ''; }} />
            </label>
            {photo && <button className="pm-btn pm-big" onClick={() => setStep('measure')}>현재 사진으로 계속</button>}
          </div>
          <ul className="pm-tips">
            <li>1배 렌즈로 세로로 들고, <b>폰을 수평으로</b> 유지한 채 나무 전체가 들어오게 찍으세요.</li>
            <li>거리는 줄자나 레이저 거리계로 <b>줄기 중심까지 수평거리</b>를 재세요. 수고 이상 떨어지면 정확합니다.</li>
            <li>밑동이 가려지거나 경사지라면 <b>기준자</b>(예: 2 m 측간)를 줄기 옆에 세우고 찍으세요.</li>
            <li><b>기울어진 나무</b>는 기울어진 방향의 <b>옆(직각 방향)</b>에서 찍으세요. 사진에서 줄기가 좌우로 기울어 보여야 정확합니다.
              카메라 쪽이나 반대쪽으로 기울어 보이면 수고가 틀립니다.</li>
          </ul>
          {msg && !(savedNo !== null && !photo) && <p className="pm-msg">{msg}</p>}
          {pending > 0 && <p className="pm-msg">전송 대기 {pending}건 <button className="pm-btn" onClick={flushQueue}>지금 전송</button></p>}
        </div>
      )}

      {step === 'measure' && (
        <div className="pm-measure">
          <div className="pm-stage">
            <div className="pm-topbar">
            {placing ? (
              <div className="pm-guide" style={{ borderColor: hdef(placing).color }}>
                <div className="pm-guide-text">
                  <b style={{ color: hdef(placing).color }}>
                    {seqMode.current ? `${CIRCLED[order.indexOf(placing)]} ` : '다시 찍기 · '}{hdef(placing).label}
                  </b>
                  {seqMode.current && <span className="pm-guide-step"> {order.indexOf(placing) + 1}/{order.length}</span>}
                  <br />{hdef(placing).guide}
                </div>
                <div className="pm-guide-btns">
                  {seqMode.current && order.indexOf(placing) > 0 && <button onClick={prevStep}>← 이전</button>}
                  <button onClick={skipStep}>{seqMode.current ? '건너뛰기' : '취소'}</button>
                </div>
                <div className="pm-guide-tip">대략 터치 → 손가락을 천천히 밀어 맞추고 떼기 · 두 손가락으로 확대</div>
              </div>
            ) : (
              <div className="pm-chips">
                {order.map((k) => (
                  <button key={k} onClick={() => replacePoint(k)} style={{ borderColor: hdef(k).color }}
                    className={pts?.[k] ? '' : 'pm-chip-missing'}>
                    {pts?.[k] ? '✓' : '＋'} {hdef(k).label}
                  </button>
                ))}
              </div>
            )}
            </div>
            <canvas
              ref={cvRef}
              className="pm-canvas"
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={onUp}
            />
          </div>
          <div className={'pm-panel' + (placing ? ' pm-panel-min' : '')}>
            {rep && (
              <div className="pm-redo">
                🔁 <b>No.{rep.treeNo} 재측정</b> — 저장하면 기존 기록을 대체합니다.
                {rep.prev && <><br />기존: 수고 {fmt(rep.prev.height, 1)}m · 흉고 {rep.prev.dbh_text || fmt(rep.prev.dbh, 1)}cm · 수관폭 {fmt(rep.prev.crown_width, 1)}m · 지하고 {fmt(rep.prev.clear_length, 1)}m</>}
              </div>
            )}
            <div className="pm-results">
              <div><span>수고</span><b>{fmt(measures?.height, 1)}</b><i>m</i></div>
              <div><span>지하고</span><b>{fmt(measures?.clear, 1)}</b><i>m</i></div>
              <div><span>수관폭</span><b>{fmt(measures?.crown, 1)}</b><i>m</i></div>
              <div>
                <span>흉고직경{measures?.dbhText ? ` (${stemCount}간)` : ''}</span>
                {measures?.dbhText
                  ? <b className="pm-dbh-text">{measures.dbhText}</b>
                  : <b>{fmt(measures?.dbh, 1)}</b>}
                <i>cm</i>
              </div>
            </div>
            {!placing && measures && ((measures.clear != null && measures.clear < 0.5) || stemCount > 1) && (
              <div className="pm-multi">
                {measures.clear != null && measures.clear < 0.5
                  ? <>지하고 <b>{fmt(measures.clear, 2)} m</b> — 0.5 m 미만입니다. 줄기가 여럿이면 줄기마다 흉고직경을 재서 <b>x+x1</b>로 기록하세요.</>
                  : <>쌍간·다간 기록 중</>}
                {stemCount > 1 && (
                  <div className="pm-multi-sum">
                    줄기별 {measures.stems?.map((d, i) => `${i + 1}) ${d == null ? '미측정' : d.toFixed(1)}`).join(' · ')}
                    <br />기록 <b>{measures.dbhText || '–'}</b> cm · 숫자 칸(70 % 규칙) {fmt(measures.dbh, 1)} cm
                  </div>
                )}
                <div className="pm-multi-btns">
                  {stemCount < MAX_STEMS && <button className="pm-btn" onClick={addStem}>＋ 줄기 추가 ({stemCount + 1}번째)</button>}
                  {stemCount > 1 && <button className="pm-btn" onClick={removeStem}>－ {stemCount}번 줄기 빼기</button>}
                </div>
              </div>
            )}
            {pts?.ax && measures && (
              <div className={'pm-lean pm-lean-' + leanClass(measures.lean)}>
                줄기 기울기 <b>{Math.abs(measures.lean).toFixed(1)}°</b> {measures.lean >= 0 ? '오른쪽' : '왼쪽'} · {leanClass(measures.lean)}
                {Math.abs(measures.lean) > 2 && <span> (흉고직경·흉고 위치 보정됨)</span>}
              </div>
            )}
            {!placing && (<>
            <div className="pm-row">
              <label>No.<input inputMode="numeric" value={treeNo} disabled={!!rep} onChange={(e) => { noTouched.current = true; setTreeNo(e.target.value.replace(/\D/g, '')); }} /></label>
              <label>수종<input list="pm-species" value={species} onChange={(e) => setSpecies(e.target.value)} /></label>
              <label>거리m<input inputMode="decimal" value={dist} onChange={(e) => setDist(e.target.value)} disabled={measures?.method === 'pole'} /></label>
              <label>기울기°<input inputMode="decimal" value={pitch} onChange={(e) => setPitch(e.target.value)} /></label>
            </div>
            <datalist id="pm-species">{speciesList.map((s) => <option key={s} value={s} />)}</datalist>
            <div className="pm-sub">
              <button className="pm-link" onClick={() => setShowLens((v) => !v)}>
                📱 {device || '기종 정보 없음'} · {f35}mm ({f35Source}) {showLens ? '▴' : '▾'}
              </button>
              {measures?.method === 'pole' && <span>기준자 거리 {fmt(measures.Dused, 2)} m</span>}
              {selected && <span className="pm-nudge">
                {hdef(selected).label}
                <button onClick={() => nudge(-1, 0)}>←</button><button onClick={() => nudge(1, 0)}>→</button>
                <button onClick={() => nudge(0, -1)}>↑</button><button onClick={() => nudge(0, 1)}>↓</button>
              </span>}
            </div>
            {showLens && <div className="pm-lensbox">{lensPicker}{lensHint}</div>}
            <label className="pm-snap">
              <input type="checkbox" checked={snapOn} onChange={(e) => { setSnapOn(e.target.checked); setLS('photoMeasure.snap', e.target.checked ? '1' : '0'); }} />
              자동 맞춤 — 터치한 곳 가까이의 경계(수관 끝·줄기 가장자리·꼭대기)에 점을 붙임
            </label>
            {notes.length > 0 && <p className="pm-note">⚠ {notes.join(' · ')}</p>}
            {msg && <p className="pm-msg">{msg}</p>}
            <div className="pm-actions">
              <button className="pm-btn" onClick={startGuided} disabled={busy}>처음부터 찍기</button>
              <button className="pm-btn" onClick={() => runDetect()} disabled={busy}>자동 점</button>
              <button className="pm-btn" onClick={() => fitView()}>맞춤</button>
              <button className="pm-btn" onClick={exportPhoto}>사진 저장</button>
              <button className="pm-btn pm-primary" onClick={save} disabled={busy || !measures}>저장</button>
            </div>
            </>)}
          </div>
        </div>
      )}
    </div>
  );
}
