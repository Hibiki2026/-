(() => {
  "use strict";
  const COMMUNITY_GAS_URL = "https://script.google.com/macros/s/AKfycbxYfSxu5e89AkAEWYy0GMSrRxkk8Wk0g-qNEH5yJ9OaHhUvT8Jj95lBM7GVGHXzdDC2Jg/exec";
  const MAX_CODE = 2000000;
  const $ = id => document.getElementById(id);
  const limits = {title:80, nickname:32, questions:200, field:2000, bytes:131072};
  const idOkay = id => typeof id === "string" && /^[0-9a-f]{32}$/.test(id);
  const cursorOkay = cursor => typeof cursor === "string" && /^\d{10,16}\.[0-9a-f]{32}$/.test(cursor);
  function status(id, text, error = false) {
    $(id).textContent = text;
    $(id).classList.toggle("community-error", error);
  }
  function node(tag, text, cls) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  }
  function clean(s, cap, label) {
    const value = typeof s === "string" ? s.trim() : "";
    if (!value || value.length > cap || /[\u0000-\u001f\u007f]/.test(value)) throw Error(label + "は1〜" + cap + "文字で入力してください。");
    return value;
  }
  function decodeCode(raw) {
    let value = raw.trim();
    if (!value || value.length > MAX_CODE) throw Error("コードを貼り付けてください（最大200万文字）。");
    if (/^https?:\/\//i.test(value)) value = new URL(value).hash;
    value = value.replace(/^(?:#?QRM3SHARE=|QRM3-)/, "").replace(/[ \t\r\n]/g, "");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw Error("セット共有リンクか、長いQRM3コードを使ってください。");
    let decoded;
    try { decoded = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(Uint8Array.from(atob(value), c => c.charCodeAt(0)))); }
    catch (_) { throw Error("共有コードを読み込めませんでした。"); }
    if (decoded?.type !== "QRM3" || !Array.isArray(decoded.sets) || !decoded.sets.length || decoded.sets.length > 500) {
      throw Error("セット入りのQRM3コードを使ってください。");
    }
    return decoded.sets;
  }
  function normalizedSet(raw, title) {
    if (!raw || typeof raw !== "object") throw Error("セットの内容が不正です。");
    const readQuestion = value => {
      const q = value?.q ?? value?.question;
      const a = value?.a ?? value?.answer ?? "";
      if (typeof q !== "string" || !q.trim() || q.length > limits.field ||
          typeof a !== "string" || !a.trim() || a.length > limits.field || /\u0000/.test(q+a)) {
        throw Error("問題文と答えはそれぞれ最大2000文字です。空欄は使えません。");
      }
      return {q,a};
    };
    const questionList = raw.questions ?? raw.items;
    if (!Array.isArray(questionList) || !questionList.length || questionList.length > limits.questions) {
      throw Error("共有できるのは1セット1〜200問です。");
    }
    const questions = questionList.map(readQuestion);
    const available = new Set(questions.map(q=>JSON.stringify(q)));
    const must = Array.isArray(raw.mustQuestions) ? raw.mustQuestions.slice(0,limits.questions) : [];
    const mustQuestions = [...new Set(must.map(item=>JSON.stringify(readQuestion(item))).filter(key=>available.has(key)))].map(item=>JSON.parse(item));
    const payload = {type:"QRM3",sets:[{name:clean(title,limits.title,"セット名"),questions,mustQuestions,checkedQuestions:[]}]};
    if (new TextEncoder().encode(JSON.stringify(payload)).length > limits.bytes) throw Error("セットのデータが大きすぎます。問題を分けて公開してください。");
    return payload;
  }
  function randomId() {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), b=>b.toString(16).padStart(2,"0")).join("");
  }
  function getJSONP(action, args = {}, timeoutMs = 12000) {
    return new Promise((resolve,reject)=>{
      const callback="qrmcb_"+randomId(), script=document.createElement("script");
      const query=new URLSearchParams({action,callback,...args});
      let finished=false;
      const finish=(error, data)=>{
        if(finished)return; finished=true;clearTimeout(timer);delete window[callback];script.remove();
        if(error) reject(error); else resolve(data);
      };
      const timer=setTimeout(()=>finish(Error("共有一覧から応答がありません。接続を確認して再試行してください。")),timeoutMs);
      window[callback]=data=>finish(null,data);
      script.onerror=()=>finish(Error("共有一覧に接続できません。時間をおいて再試行してください。"));
      script.src=COMMUNITY_GAS_URL+"?"+query;
      document.head.appendChild(script);
    });
  }
  async function api(operation, args = {}) {
    if (!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(COMMUNITY_GAS_URL)) {
      throw Error("共有一覧は初期設定待ちです。ランダム機はメニューから使えます。");
    }
    let result;
    if (operation==="list"||operation==="get") result=await getJSONP(operation,args);
    else {
      const receipt=randomId(), controller=new AbortController();
      const abortTimer=setTimeout(()=>controller.abort(),24000);
      // Browser POST contains the long code or password; only a random receipt appears in subsequent URLs.
      fetch(COMMUNITY_GAS_URL,{method:"POST",mode:"no-cors",credentials:"omit",
        headers:{"Content-Type":"text/plain;charset=UTF-8"},
        body:JSON.stringify({operation,receipt,...args}),signal:controller.signal}).catch(()=>{});
      try {
        const deadline=performance.now()+23000;
        let delay=550;
        while(performance.now()<deadline){
          await new Promise(resolve=>setTimeout(resolve,delay));
          const remaining=deadline-performance.now();
          if(remaining<=0)break;
          try {
            const response=await getJSONP("receipt",{receipt},Math.min(4000,remaining));
            if(response&&!response.pending){result=response;break;}
          } catch (_) { /* A slow response does not prove the write failed. */ }
          delay=Math.min(delay*1.45,2400);
        }
      } finally {clearTimeout(abortTimer);}
      if(!result)throw Error("処理結果を確認できませんでした。もう一度送る前に一覧を更新してください。");
    }
    if(result?.ok!==true)throw Error(typeof result?.message==="string"?result.message:"操作できませんでした。");
    return result;
  }

  let page = $("quizWorkspace").hidden ? "menu" : "quiz";
  let entries = [], cursor = null, listRev = 0, loading = false, loaded = false;
  let draft = [], adminMode = false, importing = false, publishing = false, deleting = false, selectedDelete = null;
  function pageTo(to) {
    page = to;
    $("entryMenu").hidden = to !== "menu";
    $("quizWorkspace").hidden = to !== "quiz";
    $("communityPage").hidden = to !== "community";
    $("entryBack").hidden = to === "menu";
    $("mobileMenu").hidden = to !== "quiz";
    if (to === "community") { $("communityHeading").focus(); void list(); }
    if (to === "menu") $("entryQuiz").focus();
  }
  $("entryBack").addEventListener("click", () => pageTo("menu"));
  $("entryQuiz").addEventListener("click", () => pageTo("quiz"));
  $("entryCommunity").addEventListener("click", () => pageTo("community"));

  function draw() {
    const grid = $("communityList");
    grid.replaceChildren();
    for (const entry of entries) {
      if(!idOkay(entry?.id) || typeof entry.title !== "string" || typeof entry.nickname !== "string") continue;
      const card = node("article",null,"community-item");
      const open = node("button",null,"community-open");
      open.type = "button";
      open.setAttribute("aria-label",entry.title+"を自分のセットに追加");
      open.append(node("strong",entry.title), node("span","投稿："+entry.nickname+" ／ "+entry.count+"問"), node("span","＋ このセットを追加"));
      open.addEventListener("click",()=>void add(entry,open));
      card.append(open);
      if (adminMode) {
        const remove = node("button","削除…","danger");
        remove.type = "button";
        remove.setAttribute("aria-label",entry.title+"を共有一覧から削除");
        remove.addEventListener("click",()=>openDelete(entry));card.append(remove);
      }
      grid.append(card);
    }
    $("communityMore").hidden = !cursor;
  }

  async function list(more = false) {
    if (more && (loading || !cursor)) return;
    const rev = ++listRev;
    const after = more ? cursor : null;
    loading = true;
    $("communityRefresh").disabled = true;
    $("communityMore").disabled = true;
    status("publicStatus","共有一覧を読み込み中…");
    try {
      const r = await api("list", after ? {entry_id:after} : {});
      if (rev !== listRev) return;
      const fresh = Array.isArray(r.entries) ? r.entries : [];
      entries = [...new Map((more?entries.concat(fresh):fresh).map(e=>[e.id,e])).values()];
      cursor = cursorOkay(r.nextCursor) ? r.nextCursor : null;
      loaded = true;
      draw();
      status("publicStatus",entries.length ? entries.length+"件表示中" : "まだ公開されたセットはありません。");
    } catch(e) {
      if (rev === listRev) status("publicStatus",e.message,true);
    } finally {
      if (rev === listRev) {
        loading=false;
        $("communityRefresh").disabled=false;
        $("communityMore").disabled=false;
      }
    }
  }

  async function add(entry, button) {
    if (importing) return;
    importing = true; button.disabled = true;
    status("publicStatus","セットを追加中…");
    try {
      const {entry:got} = await api("get",{entry_id:entry.id});
      if (got?.id !== entry.id || got.payload?.type !== "QRM3" || got.payload.sets?.length !== 1) throw Error("共有セットを読み込めませんでした。");
      const cleanSet = normalizedSet(got.payload.sets[0],got.title).sets[0];
      if(page !== "community") return;
      const fresh = window.importCommunitySet(entry.id,cleanSet);
      status("publicStatus",fresh ? "セットを追加しました。" : "追加済みのセットを開きます。");
      pageTo("quiz");
    } catch (e) { status("publicStatus",e.message,true); }
    finally { importing=false; button.disabled=false; }
  }

  function chooseSet() {
    const option = $("communitySetChoice");
    const raw = option.value === "" ? null : draft[Number(option.value)];
    const optionName = String(raw?.name||"名前なし");
    $("communityTitle").value = optionName;
    $("communityQuestionCount").textContent = raw ? "このセットには "+(raw.questions?.length ?? raw.items?.length ?? 0)+" 問あります。" : "公開するセットを1つ選んでください。";
    $("communitySend").disabled = !raw || publishing;
  }
  function nameMode() {
    const editing = $("communityRename").checked;
    $("communityTitleBox").hidden = !editing;
    $("communityTitle").disabled = !editing;
    $("communityTitle").required = editing;
  }
  function clearDraft() {
    draft = [];
    $("communityPublish").hidden = true;
    $("communitySetChoice").replaceChildren();
  }
  $("communityCode").addEventListener("input",()=>{if(!publishing){clearDraft();status("publishStatus","");}});
  $("communityPreview").addEventListener("click",()=>{
    if (publishing) return;
    clearDraft();
    try {
      draft=decodeCode($("communityCode").value);
      const select=$("communitySetChoice");
      if (draft.length>1){const placeholder=node("option","セットを選んでください");placeholder.value="";select.append(placeholder);}
      draft.forEach((raw,i)=>{const opt=node("option",String(raw?.name||"名前なし").slice(0,110)); opt.value=String(i); select.append(opt);});
      select.value = draft.length===1 ? "0" : "";
      $("communityKeepTitle").checked=true;$("communityRename").checked=false;
      $("communityPublish").hidden=false;nameMode();chooseSet();
      status("publishStatus","セットを確認しました。公開名とニックネームを指定してください。");
    } catch(e){status("publishStatus",e.message,true);}
  });
  $("communitySetChoice").addEventListener("change",chooseSet);
  $("communityRename").addEventListener("change",nameMode);
  $("communityKeepTitle").addEventListener("change",nameMode);
  $("communityPublish").addEventListener("submit",async event=>{
    event.preventDefault();if(publishing || $("communitySetChoice").value==="") return;
    try{
      const chosen=draft[Number($("communitySetChoice").value)];
      const title=clean($("communityRename").checked ? $("communityTitle").value : chosen?.name || "名前なし",limits.title,"セット名");
      const nickname=clean($("communityNickname").value,limits.nickname,"ニックネーム");
      const payload=normalizedSet(chosen,title);
      publishing=true;$("communitySend").disabled=true;$("communityCode").disabled=true;
      status("publishStatus","共有一覧に公開中…");
      await api("publish",{title,nickname,payload});
      $("communityCode").value="";$("communityNickname").value="";
      clearDraft();
      status("publishStatus","公開しました。共有一覧のカードから追加できます。");
      void list();
    }catch(e){status("publishStatus",e.message,true);}
    finally{publishing=false;$("communityCode").disabled=false;$("communitySend").disabled=false;}
  });
  $("communityManage").addEventListener("click",()=>{
    adminMode=!adminMode;
    $("communityManage").setAttribute("aria-pressed",String(adminMode));
    $("communityManage").textContent=adminMode?"管理を終了":"管理者";
    if(loaded) draw();
  });
  $("communityRefresh").addEventListener("click",()=>void list());
  $("communityMore").addEventListener("click",()=>void list(true));
  function openDelete(entry){
    if(deleting) return;
    selectedDelete=entry;
    $("deletePassword").value="";
    status("deleteStatus","");
    $("communityDeleteSummary").textContent="「"+entry.title+"」を共有一覧から削除します。すでに各端末に追加されたセットは消えません。";
    $("communityDelete").showModal();
    $("deletePassword").focus();
  }
  function closeDelete(){
    if(deleting) return;
    selectedDelete=null;$("deletePassword").value="";$("communityDelete").close();
  }
  $("deleteCancel").addEventListener("click",closeDelete);
  $("communityDelete").addEventListener("cancel",e=>{e.preventDefault();closeDelete();});
  $("communityDeleteForm").addEventListener("submit", async event=>{
    event.preventDefault();
    if(deleting||!selectedDelete||!$("deletePassword").value)return;
    const id=selectedDelete.id;
    const password=$("deletePassword").value;
    $("deletePassword").value="";
    deleting=true;$("deleteConfirm").disabled=true;$("deleteCancel").disabled=true;
    status("deleteStatus","確認中…");
    try {
      await api("delete",{entry_id:id,admin_password:password});
      deleting=false;closeDelete();
      entries=entries.filter(e=>e.id!==id);draw();
      status("publicStatus","共有一覧から削除しました。");
      void list();
    }catch(e){status("deleteStatus",e.message,true);$("deletePassword").focus();}
    finally{deleting=false;$("deleteConfirm").disabled=false;$("deleteCancel").disabled=false;}
  });
})();
