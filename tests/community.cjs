const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict'),path=require('node:path');
const html=fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
const legacyScript=html.match(/<script>([\s\S]*?)<\/script>/)[1];
const community=fs.readFileSync(path.join(__dirname,'../community.js'),'utf8').replace('const COMMUNITY_GAS_URL = ""','const COMMUNITY_GAS_URL = "https://script.google.com/macros/s/test/exec"');
const sample={type:'QRM3',sets:[{name:'元の名前',questions:[{q:'海の色',a:'青'}],mustQuestions:[{q:'海の色',a:'青'}],checkedQuestions:[{q:'海の色',a:'青'}]},{name:'第二',questions:[{q:'A',a:'B'}]}]};
const encoded='QRM3-'+Buffer.from(JSON.stringify(sample)).toString('base64');
const initial={sets:[{id:'my',name:'既存',questionIds:['q'],checkedIds:['q'],mustIds:[]}],questions:[{id:'q',q:'問題',a:'答え'}],activeSetId:'my',bag:[],rounds:0};
function setup({hash='',unavailable=false}={}){
 class Element {
  constructor(tag='div'){this.tagName=tag;this.value='';this.style={};this.children=[];this.listeners={};this.attrs={};this.dataset={};this.checked=false;this.hidden=false;this.disabled=false;this.open=false;this.classList={add(){},remove(){},toggle(){}};this._text='';}
  set textContent(v){this._text=v;this.children=[];}
  get textContent(){return this._text+this.children.map(c=>c.textContent).join('');}
  set innerHTML(v){this._text='';this.children=[];}
  append(...children){this.children.push(...children);}
  appendChild(child){this.append(child);return child}
  replaceChildren(...children){this._text='';this.children=children;}
  querySelectorAll(){return []}
  remove(){}
  focus(){}
  scrollIntoView(){}
  addEventListener(type,handler){this.listeners[type]=handler;}
  fire(type){return this.listeners[type]?.({preventDefault(){},target:this});}
  setAttribute(k,v){this.attrs[k]=v;}
  showModal(){this.open=true;}
  close(){this.open=false;}
 }
 const nodes=new Map(),invocations=[], alerts=[];
 const document={getElementById(id){if(!nodes.has(id))nodes.set(id,new Element());return nodes.get(id);},createElement:t=>new Element(t),querySelectorAll:()=>[],addEventListener(){}};
 for(const [,tag,id,tail] of html.matchAll(/<(\w+)[^>]*\bid="([^"]+)"([^>]*)>/g)){
  const n=document.getElementById(id);n.tagName=tag;n.hidden=/\bhidden\b/.test(tail);
 }
 const $=document.getElementById,storage=new Map([['question_random_mechanism_v3',JSON.stringify(initial)]]);
 let entry=null,denyWrite=false,hashCleared=false;
 const receipts=new Map(), itemId='1'.repeat(32);
 const crypto=require('node:crypto').webcrypto;
 const mockWindow={};
 const network=async (url,options)=>{
  const p=JSON.parse(options.body);invocations.push(p);
  assert.equal(options.mode,'no-cors');
  assert.doesNotMatch(url,/password|receipt/);
  let data;
  if(p.operation==='publish'){entry={id:itemId,title:p.title,nickname:p.nickname,count:p.payload.sets[0].questions.length,payload:p.payload};data={ok:true,entry};}
  else if(p.operation==='delete'&&p.admin_password==='admin-test'){entry=null;data={ok:true};}
  else data={ok:false,message:'パスワードが違います。'};
  receipts.set(p.receipt,data);
  return {type:'opaque'};
 };
 document.head={appendChild(script){
  const params=new URL(script.src).searchParams;
  const action=params.get('action'), cb=params.get('callback');
  queueMicrotask(()=>{
   if(unavailable){script.onerror();return;}
   let data;
   if(action==='list')data={ok:true,entries:entry?[{id:entry.id,title:entry.title,nickname:entry.nickname,count:entry.count}]:[]};
   else if(action==='get'&&params.get('entry_id')===entry?.id)data={ok:true,entry};
   else if(action==='receipt')data=receipts.get(params.get('receipt'))||{ok:true,pending:true};
   else data={ok:false,message:'セットが見つかりません。'};
   mockWindow[cb]?.(data);
  });
 }};
 const c=vm.createContext({document,window:mockWindow,localStorage:{getItem:k=>storage.get(k)??null,setItem(k,v){if(denyWrite)throw Error('full');storage.set(k,v);}},location:{hash,pathname:'/',search:''},history:{replaceState(){hashCleared=true;}},TextDecoder,TextEncoder,URL,URLSearchParams,atob,btoa,AbortController,crypto,performance,setTimeout,clearTimeout,fetch:network,alert:x=>alerts.push(x)});
 vm.runInContext(legacyScript,c);vm.runInContext(community,c);
 return {$,c,storage,alerts,invocations,setDeny:v=>denyWrite=v,cleared:()=>hashCleared,run:s=>vm.runInContext(s,c)};
}
const tick=()=>new Promise(setImmediate);
(async()=>{
 const a=setup(), {$}=a;
 assert.equal($('quizWorkspace').hidden,true);
 $('entryQuiz').fire('click');assert.equal($('quizWorkspace').hidden,false);
 $('entryBack').fire('click');$('entryCommunity').fire('click');await tick();
 assert.match($('publicStatus').textContent,/まだ公開/);
 $('communityCode').value=encoded;$('communityPreview').fire('click');
 assert.equal($('communityPublish').hidden,false);
 assert.match($('publishStatus').textContent,/ニックネーム/);
 assert.equal($('communitySetChoice').value,'');
 $('communitySetChoice').value='0';$('communitySetChoice').fire('change');
 $('communityRename').checked=true;$('communityRename').fire('change');
 assert.equal($('communityTitleBox').hidden,false);
 $('communityTitle').value='公開用の名前';$('communityNickname').value='投稿者';
 await $('communityPublish').fire('submit');await tick();
 const publication=a.invocations.find(i=>i.operation==='publish');
 assert.equal(publication.title,'公開用の名前');
 assert.equal(publication.nickname,'投稿者');
 assert.equal(publication.payload.sets.length,1);
 assert.equal(publication.payload.sets[0].checkedQuestions.length,0);
 assert.equal(publication.payload.sets[0].mustQuestions.length,1);
 assert.match($('communityList').textContent,/公開用の名前投稿：投稿者/);
 assert.ok(!$('communityList').textContent.includes(encoded));
 a.setDeny(true);$('communityList').children[0].children[0].fire('click');await tick();
 assert.match($('publicStatus').textContent,/追加されませんでした/);
 assert.equal(a.run('data.sets.length'),1);
 a.setDeny(false);$('communityList').children[0].children[0].fire('click');await tick();
 assert.equal($('quizWorkspace').hidden,false);
 assert.equal(a.run('data.sets.length'),2);
 assert.equal(a.run('data.sets[0].checkedIds[0]'),'q');
 assert.equal(a.run('data.sets[1].mustIds.length'),1);
 assert.equal(a.run('data.sets[1].checkedIds.length'),0);
 $('entryBack').fire('click');$('entryCommunity').fire('click');await tick();
 $('communityList').children[0].children[0].fire('click');await tick();
 assert.equal(a.run('data.sets.length'),2);
 $('entryBack').fire('click');$('entryCommunity').fire('click');await tick();$('communityManage').fire('click');
 $('communityList').children[0].children[1].fire('click');assert.equal($('communityDelete').open,true);
 $('deletePassword').value='wrong';await $('communityDeleteForm').fire('submit');
 assert.match($('deleteStatus').textContent,/違います/);
 assert.equal($('communityList').children.length,1);
 $('deletePassword').value='admin-test';await $('communityDeleteForm').fire('submit');await tick();
 assert.equal($('communityDelete').open,false);
 assert.equal($('communityList').children.length,0);
 assert.equal(a.run('data.sets.length'),2);
 assert.ok(!Array.from(a.storage.values()).some(s=>s.includes('admin-test')));
 const offline=setup({unavailable:true});offline.$('entryCommunity').fire('click');await tick();
 assert.match(offline.$('publicStatus').textContent,/接続できません/);
 offline.$('entryBack').fire('click');offline.$('entryQuiz').fire('click');
 assert.equal(offline.$('quizWorkspace').hidden,false);
 const legacy=setup({hash:'#QRM3SHARE='+encoded.slice(5)});
 assert.equal(legacy.$('quizWorkspace').hidden,false);
 assert.equal(legacy.run('data.sets.length'),3);assert.equal(legacy.cleared(),true);
 console.log('PASS menu, legacy links, title/nickname, one-click copy and backup, capacity failure, admin rejection, local copies retained, offline menu');
})().catch(e=>{console.error(e);process.exitCode=1});
