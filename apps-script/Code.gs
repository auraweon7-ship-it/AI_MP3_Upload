/**
 * 녹음 과제 제출 – 백엔드 (Google Apps Script)
 *
 * 배포: [배포] → [새 배포] → 유형 "웹 앱"
 *   - 다음 사용자 인증정보로 실행: 나(교수자)
 *   - 액세스 권한이 있는 사용자: 모든 사용자
 * 학생 파일은 교수자 계정의 구글 드라이브 폴더에 저장됩니다.
 */

// ───────────── 설정 ─────────────
// 교수자 관리 모드 비밀번호 (변경하려면 이 값을 바꾼 뒤 "새 버전"으로 다시 배포)
const ADMIN_PIN = 'korea1234';
const TIMEZONE = 'Asia/Seoul';
const MAX_BYTES = 30 * 1024 * 1024; // 업로드 최대 30MB
const ASG_PREFIX = 'asg_';

// ───────────── 진입점 ─────────────
function doGet() {
  return json_({ ok: true, service: 'voice-submit', time: new Date().toISOString() });
}

function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const handler = ACTIONS[body.action];
    if (!handler) throw new Error('알 수 없는 요청입니다.');
    return json_(Object.assign({ ok: true }, handler(body)));
  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  }
}

const ACTIONS = {
  ping: function () { return { service: 'voice-submit', version: 2 }; },
  getAssignment: function (b) { return { assignment: publicView_(getAsg_(b.id)) }; },
  submit: submit_,
  adminLogin: function (b) { auth_(b); return {}; },
  adminList: function (b) { auth_(b); return { assignments: listAsg_().map(adminView_) }; },
  adminSave: function (b) { auth_(b); return { assignment: adminView_(saveAsg_(b.assignment || {})) }; },
  adminDelete: function (b) { auth_(b); deleteAsg_(b.id); return {}; }
};

// ───────────── 학생 제출 ─────────────
function submit_(b) {
  const a = getAsg_(b.id);
  if (a.active === false) throw new Error('현재 제출이 마감된 과제입니다.');

  const dept = clean_(b.dept, '학과');
  const major = clean_(b.major, '전공');
  const sid = clean_(b.studentId, '학번');
  const name = clean_(b.name, '성명');

  if (!b.data) throw new Error('녹음 파일이 없습니다.');
  const bytes = Utilities.base64Decode(String(b.data));
  if (bytes.length < 1000) throw new Error('녹음 파일이 비어 있습니다. 다시 녹음해 주세요.');
  if (bytes.length > MAX_BYTES) throw new Error('파일이 너무 큽니다. (최대 30MB)');
  const isMp3 = (bytes[0] & 0xff) === 0xff || (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33);
  if (!isMp3) throw new Error('MP3 파일 형식이 아닙니다.');

  const date = Utilities.formatDate(new Date(), TIMEZONE, 'yyyyMMdd');
  const base = [major, sid, name, date].join('_');
  const folder = DriveApp.getFolderById(a.folderId);

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  let fileName, file;
  try {
    // 같은 날 다시 제출하면 덮어쓰지 않고 _2, _3 … 을 붙입니다.
    fileName = base + '.mp3';
    let n = 2;
    while (folder.getFilesByName(fileName).hasNext()) fileName = base + '_' + (n++) + '.mp3';
    file = folder.createFile(Utilities.newBlob(bytes, 'audio/mpeg', fileName));
  } finally {
    lock.releaseLock();
  }
  file.setDescription(
    '과제: ' + a.title + '\n학과: ' + dept + '\n전공: ' + major + '\n학번: ' + sid + '\n성명: ' + name +
    '\n제출: ' + Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss')
  );
  return { fileName: fileName, size: bytes.length };
}

function clean_(v, label) {
  const s = String(v == null ? '' : v)
    .replace(/[\\\/:*?"<>|_\r\n\t]/g, '-') // 파일명 금지문자·구분자(_) 제거
    .replace(/\s+/g, '')
    .slice(0, 40);
  if (!s) throw new Error(label + '을(를) 입력해 주세요.');
  return s;
}

// ───────────── 과제(폴더) 관리 ─────────────
function props_() { return PropertiesService.getScriptProperties(); }

function getAsg_(id) {
  if (!id) throw new Error('과제 정보가 없습니다. QR코드로 다시 접속해 주세요.');
  const raw = props_().getProperty(ASG_PREFIX + String(id));
  if (!raw) throw new Error('존재하지 않거나 삭제된 과제입니다.');
  return JSON.parse(raw);
}

function listAsg_() {
  const all = props_().getProperties();
  return Object.keys(all)
    .filter(function (k) { return k.indexOf(ASG_PREFIX) === 0; })
    .map(function (k) { return JSON.parse(all[k]); })
    .sort(function (x, y) { return String(y.createdAt).localeCompare(String(x.createdAt)); });
}

function saveAsg_(input) {
  const title = String(input.title || '').trim().slice(0, 80);
  if (!title) throw new Error('과제명을 입력하세요.');
  const folderId = parseFolderId_(input.folder);
  let folder;
  try {
    folder = DriveApp.getFolderById(folderId);
    folder.getName();
  } catch (err) {
    throw new Error('드라이브 폴더에 접근할 수 없습니다. 폴더 주소(URL)와 권한을 확인하세요.');
  }
  const existing = input.id ? getAsg_(input.id) : null;
  const a = {
    id: existing ? existing.id : newId_(),
    title: title,
    note: String(input.note || '').trim().slice(0, 300),
    folderId: folderId,
    folderName: folder.getName(),
    active: input.active !== false,
    createdAt: existing ? existing.createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  props_().setProperty(ASG_PREFIX + a.id, JSON.stringify(a));
  return a;
}

function deleteAsg_(id) {
  getAsg_(id);
  props_().deleteProperty(ASG_PREFIX + String(id)); // 과제 정보만 삭제, 드라이브 파일은 그대로 둡니다.
}

function parseFolderId_(v) {
  const s = String(v || '').trim();
  const m = s.match(/\/folders\/([\w-]+)/) || s.match(/[?&]id=([\w-]+)/);
  const id = m ? m[1] : s;
  if (!/^[\w-]{10,}$/.test(id)) throw new Error('올바른 구글 드라이브 폴더 주소(URL)를 입력하세요.');
  return id;
}

function newId_() {
  const chars = 'abcdefghijkmnpqrstuvwxyz23456789';
  let id = '';
  for (let i = 0; i < 10; i++) id += chars.charAt(Math.floor(Math.random() * chars.length));
  return id;
}

function publicView_(a) {
  return { id: a.id, title: a.title, note: a.note, active: a.active !== false };
}

function adminView_(a) {
  return Object.assign({}, a, { folderUrl: 'https://drive.google.com/drive/folders/' + a.folderId });
}

// ───────────── 인증 ─────────────
function auth_(b) {
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get('pin_fail') || 0);
  if (fails >= 10) throw new Error('비밀번호 오류가 많아 10분간 잠겼습니다.');
  if (String(b.pin || '') !== ADMIN_PIN) {
    cache.put('pin_fail', String(fails + 1), 600);
    Utilities.sleep(800);
    throw new Error('비밀번호가 올바르지 않습니다.');
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/** 편집기에서 한 번 실행하면 드라이브 권한 승인 창이 뜹니다. */
function authorize() {
  DriveApp.getRootFolder().getName();
  Logger.log('권한 승인 완료');
}
