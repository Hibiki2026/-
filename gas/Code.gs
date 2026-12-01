// 問題ランダム機・共有一覧 専用。既存のGASには貼らず、新しいプロジェクトを使用。
const QRM_SERVICE = 'quiz-community-gas-v1';
const QRM_ADMIN_SALT = '__SETUP_SALT__';
const QRM_ADMIN_HASH = '__SETUP_HASH__';
const QRM_ENTRY = 'QRM_SHARED_';
const QRM_FOLDER_KEY = 'QRM_FOLDER';
const QRM_POST_PREFIX = 'QRM_POST_';
const QRM_ID = /^[0-9a-f]{32}$/;
const QRM_MAX_BYTES = 131072;
const QRM_MAX_SETS = 300;

function doGet(e) {
  const p = e && e.parameter || {};
  const callback = p.callback || '';
  if (callback && !/^qrmcb_[0-9a-f]{32}$/.test(callback)) return qrmOutput_({ok:false}, '');
  let result;
  try {
    if (p.action === 'list') result = qrmList_(p.entry_id);
    else if (p.action === 'get') result = qrmGet_(p.entry_id);
    else if (p.action === 'receipt') {
      if (!QRM_ID.test(p.receipt || '')) result = qrmError_('確認番号が正しくありません。');
      else {
        const raw = CacheService.getScriptCache().get(QRM_POST_PREFIX + p.receipt);
        result = raw ? JSON.parse(raw) : {ok:true,pending:true};
      }
    } else if (!p.action || p.action === 'ping') {
      result = {ok:true,service:QRM_SERVICE};
    } else result = qrmError_('操作が正しくありません。');
  } catch (_) { result = qrmError_('共有一覧を読み込めませんでした。'); }
  return qrmOutput_(result, callback);
}

function doPost(e) {
  const raw = e && e.postData && e.postData.contents;
  if (typeof raw !== 'string' || raw.length > 180000) return qrmOutput_(qrmError_('共有データが大きすぎます。'), '');
  let request;
  try { request = JSON.parse(raw); } catch (_) { return qrmOutput_(qrmError_('データの形式が正しくありません。'), ''); }
  if (!request || typeof request.receipt !== 'string' || !QRM_ID.test(request.receipt)) {
    return qrmOutput_(qrmError_('確認番号が正しくありません。'), '');
  }
  const key = QRM_POST_PREFIX + request.receipt;
  const cache = CacheService.getScriptCache();
  const lock = LockService.getScriptLock();
  let result;
  if (!lock.tryLock(5000)) result = qrmError_('混み合っています。少し待ってもう一度試してください。');
  else {
    try {
      const done = cache.get(key);
      if (done) return qrmOutput_(JSON.parse(done), '');
      const props = PropertiesService.getScriptProperties();
      if (request.operation === 'publish') result = qrmPublish_(props, request);
      else if (request.operation === 'delete') result = qrmDelete_(props, request);
      else result = qrmError_('操作が正しくありません。');
      cache.put(key, JSON.stringify(result), 600);
    } catch (error) {
      result = qrmError_(error && error.qrmMessage || '共有一覧に保存できませんでした。');
      cache.put(key, JSON.stringify(result), 600);
    } finally { lock.releaseLock(); }
  }
  if (result && !result.ok && !cache.get(key)) cache.put(key, JSON.stringify(result), 600);
  return qrmOutput_(result, '');
}

function qrmOutput_(result, callback) {
  const body = JSON.stringify(result).replace(/</g,'\\u003c').replace(/\u2028/g,'\\u2028').replace(/\u2029/g,'\\u2029');
  return ContentService.createTextOutput(callback ? callback + '(' + body + ');' : body)
    .setMimeType(callback ? ContentService.MimeType.JAVASCRIPT : ContentService.MimeType.JSON);
}
function qrmError_(message) { return {ok:false,message:message}; }
function qrmFail_(message) { const e = new Error('QRM validation');e.qrmMessage=message;throw e; }
function qrmProps_() { return PropertiesService.getScriptProperties(); }
function qrmEntry_(raw) { try { return raw ? JSON.parse(raw) : null; } catch (_) { return null; } }
function qrmMeta_(entry) {
  return {id:entry.id,title:entry.title,nickname:entry.nickname,count:entry.count,createdAt:entry.createdAt};
}
function qrmEntries_(props) {
  const all = props.getProperties();
  return Object.keys(all).filter(key => key.startsWith(QRM_ENTRY))
    .map(key => qrmEntry_(all[key])).filter(entry => entry && QRM_ID.test(entry.id))
    .sort((a,b) => b.createdAt-a.createdAt || b.id.localeCompare(a.id));
}
function qrmList_(cursor) {
  const items = qrmEntries_(qrmProps_());
  let index = 0;
  if (cursor) {
    const match = /^(\d{10,16})\.([0-9a-f]{32})$/.exec(cursor);
    if (!match || !Number.isSafeInteger(Number(match[1]))) return qrmError_('一覧を更新してください。');
    const date = Number(match[1]), id = match[2];
    index = items.findIndex(x => x.createdAt < date || (x.createdAt === date && x.id < id));
    if (index < 0) return {ok:true,entries:[],nextCursor:null};
  }
  const entries = items.slice(index,index+30).map(qrmMeta_);
  const last = entries[entries.length-1];
  return {ok:true,entries:entries,nextCursor:last&&items.length>index+30?last.createdAt+'.'+last.id:null};
}
function qrmGet_(id) {
  if (!QRM_ID.test(id||'')) return qrmError_('セットが見つかりません。');
  const entry = qrmEntry_(qrmProps_().getProperty(QRM_ENTRY+id));
  if (!entry) return qrmError_('このセットは共有一覧から削除されています。');
  const payload = JSON.parse(DriveApp.getFileById(entry.fileId).getBlob().getDataAsString('UTF-8'));
  return {ok:true,entry:Object.assign(qrmMeta_(entry),{payload:payload})};
}
function qrmName_(value, max, label) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length>max || /[\u0000-\u001f\u007f]/.test(text)) qrmFail_(label+'は1〜'+max+'文字で入力してください。');
  return text;
}
function qrmPayload_(request, title) {
  const payload = request.payload;
  if (!payload || payload.type!=='QRM3' || !Array.isArray(payload.sets) || payload.sets.length!==1) qrmFail_('公開できるのは一度に1セットです。');
  const set = payload.sets[0], questions = set && set.questions;
  if (!Array.isArray(questions) || questions.length<1 || questions.length>200) qrmFail_('共有できるのは1セット1〜200問です。');
  const normalize = q => {
    if (!q || typeof q.q!=='string' || typeof q.a!=='string' || !q.q.trim() || !q.a.trim() ||
      q.q.length>2000 || q.a.length>2000 || /\u0000/.test(q.q+q.a)) {
      qrmFail_('問題と答えはそれぞれ1〜2000文字で入力してください。');
    }
    return {q:q.q,a:q.a};
  };
  const normalized = questions.map(normalize);
  const available = new Set(normalized.map(q=>JSON.stringify(q)));
  const must = Array.isArray(set.mustQuestions) ? set.mustQuestions : [];
  if (must.length>normalized.length) qrmFail_('必須問題の数が正しくありません。');
  const flags = [...new Set(must.map(q=>JSON.stringify(normalize(q))))];
  if (flags.some(q=>!available.has(q))) qrmFail_('必須問題はセット内の問題から指定してください。');
  const safe = {type:'QRM3',sets:[{name:title,questions:normalized,mustQuestions:flags.map(s=>JSON.parse(s)),checkedQuestions:[]}]};
  return {text:JSON.stringify(safe),count:normalized.length};
}
function qrmPublish_(props, request) {
  const key = QRM_ENTRY+request.receipt;
  const prior = qrmEntry_(props.getProperty(key));
  if (prior) return {ok:true,entry:qrmMeta_(prior)};
  const title = qrmName_(request.title,80,'セット名'), nickname = qrmName_(request.nickname,32,'ニックネーム');
  const payload = qrmPayload_(request,title);
  const data = Utilities.newBlob(payload.text,'application/json',request.receipt+'.json');
  if (data.getBytes().length>QRM_MAX_BYTES) return qrmError_('セットが大きすぎます。問題を分けて公開してください。');
  const now = Date.now(), window = Math.floor(now/3600000);
  const limit = qrmEntry_(props.getProperty('QRM_PUBLISH_LIMIT'));
  const count = limit&&limit.window===window?limit.count:0;
  if (count>=35) return qrmError_('公開の上限に達しました。時間をおいて試してください。');
  if (qrmEntries_(props).length>=QRM_MAX_SETS) return qrmError_('公開一覧の保存上限に達しました。');
  let folderId = props.getProperty(QRM_FOLDER_KEY);
  if (!folderId) {
    const folder = DriveApp.createFolder('問題ランダム機 - 共有セット専用');
    folderId = folder.getId();
    props.setProperty(QRM_FOLDER_KEY,folderId);
  }
  const file = DriveApp.getFolderById(folderId).createFile(data);
  const entry = {id:request.receipt,title:title,nickname:nickname,count:payload.count,createdAt:now,fileId:file.getId()};
  try { props.setProperties({[key]:JSON.stringify(entry),QRM_PUBLISH_LIMIT:JSON.stringify({window:window,count:count+1})}); }
  catch (_) { try { file.setTrashed(true); } catch (ignored) {} return qrmError_('公開セットを保存できませんでした。'); }
  return {ok:true,entry:qrmMeta_(entry)};
}
function qrmHash_(password) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,QRM_ADMIN_SALT+'\n'+password,Utilities.Charset.UTF_8);
  return bytes.map(n=>('0'+(n&255).toString(16)).slice(-2)).join('');
}
function qrmEqual_(a,b) {
  let diff=a.length^b.length;
  for(let i=0;i<Math.max(a.length,b.length);i++) diff|=(a.charCodeAt(i)||0)^(b.charCodeAt(i)||0);
  return diff===0;
}
function qrmDelete_(props, request) {
  const password = request.admin_password, id = request.entry_id;
  if (!QRM_ID.test(id||'')) return qrmError_('セットが見つかりません。');
  const override = props.getProperty('QUIZ_ADMIN_PASSWORD');
  if (!override && !/^[0-9a-f]{64}$/.test(QRM_ADMIN_HASH)) return qrmError_('管理者パスワードが設定されていません。');
  if (typeof password!=='string'||password.length<1||password.length>128) return qrmError_('管理者パスワードが違います。');
  const window = Math.floor(Date.now()/300000);
  const attempts = qrmEntry_(props.getProperty('QRM_DELETE_ATTEMPTS'));
  const count = attempts&&attempts.window===window?attempts.count:0;
  if(count>=6) return qrmError_('試行回数が上限です。少し待ってから試してください。');
  const expected = override ? qrmHash_(override) : QRM_ADMIN_HASH;
  if(!qrmEqual_(qrmHash_(password),expected)){
    props.setProperty('QRM_DELETE_ATTEMPTS',JSON.stringify({window:window,count:count+1}));
    return qrmError_('管理者パスワードが違います。');
  }
  const key=QRM_ENTRY+id, entry=qrmEntry_(props.getProperty(key));
  if(!entry) return qrmError_('このセットはすでに一覧から削除されています。');
  props.deleteProperty(key);
  props.deleteProperty('QRM_DELETE_ATTEMPTS');
  try { DriveApp.getFileById(entry.fileId).setTrashed(true); } catch (_) {}
  return {ok:true};
}
