import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {domFixture,TestContext} from './dom-fixture.mjs';
const source=readFileSync(new URL('../lib/client.js',import.meta.url),'utf8');
const pkg=JSON.parse(readFileSync(new URL('../package.json',import.meta.url)));
const plain=x=>JSON.parse(JSON.stringify(x));
class Observable{
  constructor(value){this.value=value;this.listeners=new Set();}
  getSnapshot(){return this.value;}
  subscribe(fn){this.listeners.add(fn);return()=>this.listeners.delete(fn);}
  emit(){[...this.listeners].forEach(fn=>fn());}
}
function load(extra={}){
  let registration;
  const window=extra.window||{};window.__ModuleLoader__={load(r){registration=r;}};
  const sandbox={window,console,setTimeout,clearTimeout,Map,Set,Promise,...extra};sandbox.window=window;
  vm.runInNewContext(source,sandbox,{filename:'client.js'});
  return {registration,plugin:registration.factory(id=>{assert.equal(id,'react');return {createElement(){},useState(){return [0,()=>{}];},useEffect(){}};}),sandbox,window};
}
function fixture(opts={}){
  const {plugin,window:win}=load();
  const list=new Observable({phase:opts.phase||'ready',ids:['a','b','c'],byId:{a:{id:'a',displayTitle:'A',blank:false,running:false,retainedBy:{mainView:1}},b:{id:'b',displayTitle:'B',blank:false,running:false,retainedBy:{}},c:{id:'c',displayTitle:'C',blank:false,running:false,retainedBy:{}}}});
  const status=new Observable(new Map()),workspaces=new Observable({items:[],archivedSessionIds:[]}),panel=new Observable({activePanelId:null});
  const calls=[],refs=[],values=new Map();if(opts.raw)values.set(plugin.storageKey,opts.raw);
  if(opts.trace)values.set(plugin.traceKey,JSON.stringify({version:1,events:opts.trace}));
  if(opts.prefs)values.set('dsh-session-tabs.prefs.v1',JSON.stringify({version:1,...opts.prefs}));
  const storage={getItem:k=>values.get(k)||null,setItem:(k,v)=>{values.set(k,v);}};
  const services={sessions:{list,retain(id,options){
    calls.push(['retain',id,options.source]);
    const r={id,released:false,ready:opts.rejectReady?Promise.reject(new Error('open failed')):Promise.resolve(),release(){if(r.released)return;r.released=true;const row=list.value.byId[id];if(row){delete row.retainedBy[options.source];list.emit();}}};refs.push(r);
    list.value.byId[id].retainedBy[options.source]=1;list.emit();return r;
  }},uiSession:{sessionStatus:status},workspaces:{list:workspaces},layout:{panelInfo:panel,toggleSidebar(){calls.push(['toggleSidebar']);}},uiWorkspace:{
    openSession(id){if(opts.failOpen)throw new Error('navigation failure');calls.push(['open',id]);Object.values(list.value.byId).forEach(row=>delete row.retainedBy.mainView);list.value.byId[id].retainedBy.mainView=1;list.emit();},
    startSession(){calls.push(['new']);if(opts.noCreate)return;const id='new'+calls.length;list.value.byId[id]={id,displayTitle:'new',blank:true,retainedBy:{}};services.uiWorkspace.openSession(id);}
  }};
  // The service guard rejects undeclared injection, unlike a permissive plain ctx.
  const ctx=new Proxy({}, {get(_,key){if(key==='get')return name=>services[name];assert.ok(plugin.inject.includes(key),'undeclared service '+String(key));return services[key];}});
  const controller=plugin.createController(ctx,{storage,lang:()=>opts.lang||'en',handoffDelay:opts.handoffDelay});
  return {plugin,ctx,services,controller,list,status,workspaces,panel,calls,refs,storage,values,window:win};
}
test('published module shape, lazy import, declared services and metadata',()=>{
  const r=load();assert.equal(r.registration.id,pkg.name);assert.equal(typeof r.plugin.apply,'function');assert.equal(r.plugin.default,undefined);assert.deepEqual(Object.keys(r.window),['__ModuleLoader__']);
  for(const file of [pkg.main,pkg.icon,pkg.dsh.bundle.patch,pkg.exports['./client']])assert.ok(readFileSync(new URL('../'+file,import.meta.url)).length);
  assert.equal(pkg.dsh.client.platform,'web');
});
test('parse rejects malformed, future and unsafe data; de-duplicates and bounds IDs',()=>{
  const {plugin}=load();assert.deepEqual(plain(plugin.parse('{')), {version:1,enabled:true,ids:[],active:null});
  assert.equal(plugin.parse('{"version":2,"ids":["x"]}').ids.length,0);
  const state=plugin.parse({version:1,ids:['a','a','',3,null,'\u0000',...Array.from({length:250},(_,i)=>'s'+i)],active:'a'});
  assert.equal(state.ids.length,200);assert.equal(state.ids[0],'a');assert.equal(state.active,'a');assert.deepEqual(plain(plugin.parse(plugin.serialize(state))),plain(state));
});
test('initial active reference has its own source; inactive restored IDs do not open history',()=>{
  const f=fixture({raw:'{"version":1,"ids":["a","b","c"],"active":"a"}'});
  assert.deepEqual(f.calls,[['retain','a','dsh-session-tabs']]);assert.equal(f.controller.snapshot().retained,1);assert.equal(f.list.value.byId.a.retainedBy.mainView,1);
  f.controller.dispose();
});
test('restore once after ready, prune removed IDs, and do not steal focus later',()=>{
  const f=fixture({phase:'pending',raw:'{"version":1,"ids":["a","b","gone"],"active":"b"}'});
  assert.equal(f.calls.some(c=>c[0]==='open'),false);f.list.value.phase='ready';f.list.emit();
  assert.equal(f.controller.snapshot().active,'b');assert.deepEqual(plain(f.controller.snapshot().ids),['a','b']);
  f.controller.open('a');f.list.emit();assert.equal(f.controller.snapshot().active,'a');f.controller.dispose();
});
test('native navigation and per-session input lifecycle survive switching',()=>{
  const f=fixture();f.controller.open('b');assert.equal(f.controller.snapshot().active,'b');
  assert.equal(f.refs.filter(r=>!r.released).length,2);assert.equal(f.list.value.byId.a.retainedBy.mainView,undefined);
  assert.equal(f.list.value.byId.a.retainedBy['dsh-session-tabs'],1);f.controller.dispose();
});
test('opening a tab navigates first and takes its keepalive ref only after the switch settles',()=>{
  const f=fixture();f.controller.open('b');
  const openAt=f.calls.findIndex(c=>c[0]==='open'&&c[1]==='b');
  const retainAt=f.calls.findIndex(c=>c[0]==='retain'&&c[1]==='b');
  assert.ok(openAt>=0&&retainAt>openAt,'retain must follow navigation, not sit on the click path');
  assert.equal(f.refs.find(r=>r.id==='b').released,false);f.controller.dispose();
});
test('closing a running tab never cancels and retains it until idle',()=>{
  const f=fixture();f.controller.open('b');f.list.value.byId.a.running=true;f.status.value.set('a',{running:true});f.status.emit();
  f.controller.close('a');assert.equal(f.controller.snapshot().ids.includes('a'),false);assert.equal(f.refs.find(r=>r.id==='a').released,false);
  assert.equal(f.calls.some(c=>['cancel','delete','archive'].includes(c[0])),false);
  f.list.value.byId.a.running=false;f.status.value.set('a',{running:false});f.status.emit();assert.equal(f.refs.find(r=>r.id==='a').released,true);f.controller.dispose();
});
test('pending interaction outranks running and closing preserves its ownership',()=>{
  const f=fixture();f.controller.open('b');f.status.value.set('a',{running:true,pendingInteraction:{key:'approval-a'}});f.status.emit();assert.equal(f.controller.status('a'),'pending');
  f.controller.close('a');assert.equal(f.refs.find(r=>r.id==='a').released,false);f.controller.dispose();
});
test('close active selects a neighbour; final close creates a blank without readding the old tab',()=>{
  const f=fixture();f.controller.open('b');f.controller.close('b');assert.equal(f.controller.snapshot().active,'a');
  f.controller.close('a');
  // The browser fallback still asks the host for a replacement draft, but a blank draft never
  // becomes a tab on its own. The strip is empty and nothing is selected until the reader acts.
  assert.equal(f.calls.some(c=>c[0]==='new'),true,'the fallback asks for a replacement');
  assert.equal(f.controller.snapshot().active,null);assert.deepEqual(plain(f.controller.snapshot().ids),[]);
  assert.equal(f.controller.snapshot().ids.includes('a'),false);f.controller.dispose();
});
test('closing the active tab is not undone by a stale mainView during the switch',async()=>{
  // Reproduces the user-visible race: closing active tab c asks the host to open b, but the host
  // publishes retainedBy.mainView one task later. In that window current(list) still reads c;
  // sync() must not re-adopt the id that close() just suppressed and removed.
  const f=fixture({raw:'{"version":1,"enabled":true,"ids":["a","b","c"],"active":"c"}'});
  f.services.uiWorkspace.openSession=id=>{
    f.calls.push(['open',id]);
    setTimeout(()=>{
      Object.values(f.list.value.byId).forEach(row=>delete row.retainedBy.mainView);
      f.list.value.byId[id].retainedBy.mainView=1;
      f.list.emit();
    },0);
  };
  assert.deepEqual(plain(f.controller.snapshot().ids),['a','b','c']);
  assert.equal(f.controller.snapshot().active,'c');
  f.controller.close('c');
  // First click removes c and starts the switch. The stale mainView notification arrives next.
  assert.deepEqual(plain(f.controller.snapshot().ids),['a','b'],'c must be removed on the close click');
  await new Promise(resolve=>setTimeout(resolve,0));
  const s=f.controller.snapshot();
  assert.deepEqual(plain(s.ids),['a','b'],'the stale mainView must not re-adopt the closing tab');
  assert.equal(s.active,'b','selection settles on the neighbour');
  f.controller.dispose();
});
test('diagnostics records who enrolled each tab without changing behaviour',()=>{
  const f=fixture();
  f.controller.open('b');
  const d=f.controller.diagnostics();
  assert.ok(d.adoptions.some(x=>x.id==='b'&&x.source==='open'));
  assert.deepEqual(plain(d.ids),['a','b']);
  assert.equal(d.active,'b');
  // Read-only: the returned copy cannot be used to mutate internal state.
  d.adoptions.push({fake:true});d.ids.push('fake');d.adoptions[0].ids.push('nested-fake');
  assert.deepEqual(plain(f.controller.diagnostics().ids),['a','b']);
  assert.equal(f.controller.diagnostics().adoptions[0].ids.includes('nested-fake'),false,'nested event data is copied too');
  f.controller.dispose();
});
test('adoption trace is persisted for after-the-fact diagnosis',()=>{
  const f=fixture();f.controller.open('b');
  const saved=JSON.parse(f.values.get(f.plugin.traceKey));
  const event=saved.events.find(x=>x.type==='adopt'&&x.id==='b'&&x.source==='open');
  assert.ok(event,'the enrolment must be readable from storage');
  assert.equal(event.blank,false);assert.equal(event.hasRow,true);assert.equal(event.title,'B');assert.equal(event.mainView,'a');
  assert.ok(event.ids.includes('b'));assert.equal(saved.events.some(x=>x.type==='boot'),true);
  // A later controller (reload/restart) keeps the previous events instead of overwriting them.
  const g=fixture({trace:saved.events});
  const d=g.controller.diagnostics();
  assert.ok(d.adoptions.some(x=>x.id==='b'&&x.source==='open'&&x.type==='adopt'));
  assert.ok(d.adoptions.some(x=>x.type==='boot'));
  assert.equal(d.traceKey,f.plugin.traceKey);
  f.controller.dispose();g.controller.dispose();
});
test('closing the last blank tab leaves an empty strip; the host draft earns no tab',()=>{
  const f=fixture();f.list.value.byId.a.blank=true;f.controller.close('a');
  const s=f.controller.snapshot();assert.equal(s.ids.length,0,'a host-made blank draft must not appear as a tab');
  assert.equal(s.ids.includes('a'),false);f.controller.dispose();
});
test('closing the final tab on desktop asks the host to close the window',()=>{
  const f=fixture();let closed=0;
  f.services.shortcuts={closeWindow(){closed++;return Promise.resolve();}};
  f.window.dshDesktop={keyboard:{}};
  f.controller.close('a');
  assert.equal(closed,1);
  assert.equal(f.calls.some(c=>c[0]==='new'),false,'no replacement blank when the window closes');
  f.controller.dispose();
});
test('closing the last blank tab still works when the host reuses the same blank session',()=>{
  const f=fixture();f.list.value.byId.a.blank=true;
  f.services.uiWorkspace.startSession=()=>f.services.uiWorkspace.openSession('a');
  f.controller.close('a');
  assert.deepEqual(plain(f.controller.snapshot().ids),['a']);assert.equal(f.controller.snapshot().active,'a');
  f.controller.dispose();
});
test('new command reopens a closed blank even when native startSession reuses it',()=>{
  // The reused blank becomes the main view, so it earns its tab back immediately: `+` must
  // visibly do something, not silently leave the strip unchanged.
  const f=fixture();f.list.value.byId.a.blank=true;
  // Closing the last tab now asks the host for a fresh blank, so suppress it here to exercise
  // the `+`-reuses-the-blank path on its own.
  f.services.uiWorkspace.startSession=()=>{};
  f.controller.close('a');assert.deepEqual(plain(f.controller.snapshot().ids),['a'],'a reused blank keeps its tab');
  f.controller.newSession();assert.deepEqual(plain(f.controller.snapshot().ids),['a']);assert.equal(f.controller.snapshot().active,'a');f.controller.dispose();
});
test('a running/pending blank main view is never enrolled',()=>{
  const f=fixture({raw:'{"version":1,"enabled":true,"ids":["a"],"active":"a"}'});
  Object.values(f.list.value.byId).forEach(row=>delete row.retainedBy.mainView);
  f.list.value.byId.d={id:'d',displayTitle:'',blank:true,running:true,retainedBy:{mainView:1}};
  f.status.value.set('d',{running:true,pendingInteraction:{key:'approval-d'}});
  f.list.emit();
  const s=f.controller.snapshot();
  assert.deepEqual(plain(s.ids),['a'],'an unrequested host draft must not earn a tab');
  assert.equal(s.active,null,'a tab-less draft is not a selection');
  f.controller.dispose();
});
test('persisted blank IDs are dropped on the first ready projection',()=>{
  const f=fixture({phase:'pending',raw:'{"version":1,"ids":["a","draft"],"active":"a"}'});
  Object.values(f.list.value.byId).forEach(row=>delete row.retainedBy.mainView);
  f.list.value.byId.draft={id:'draft',displayTitle:'',blank:true,retainedBy:{mainView:1}};
  f.list.value.phase='ready';f.list.emit();
  const s=f.controller.snapshot();
  assert.deepEqual(plain(s.ids),['a'],'a blank restored from storage cannot become a tab');
  assert.equal(s.active,'a','the saved real tab is restored, not the pruned draft');
  f.controller.dispose();
});
test('blank tabs are session-only and never persisted',()=>{
  const f=fixture({raw:'{"version":1,"enabled":true,"ids":["a"],"active":"a"}'});
  f.controller.newSession();
  const blank=f.controller.snapshot().active;
  assert.ok(blank&&blank.startsWith('new'));assert.equal(f.controller.snapshot().ids.includes(blank),true);
  f.controller.dispose();
  const saved=JSON.parse(f.values.get('dsh-session-tabs.v1'));
  assert.deepEqual(saved.ids,['a'],'only real sessions may reach storage');
  assert.equal(saved.active,null,'a blank tab cannot be the restored selection');
});
test('external storage merges cannot re-enroll a known blank row',()=>{
  const f=fixture({raw:'{"version":1,"ids":["a"],"active":"a"}'});
  f.list.value.byId.d={id:'d',displayTitle:'',blank:true,retainedBy:{}};
  f.controller.external(JSON.stringify({version:1,ids:['a','d'],active:'a'}));
  assert.deepEqual(plain(f.controller.snapshot().ids),['a']);
  f.controller.dispose();
});
test('newSession leaves no tab when navigation fails',async()=>{
  const f=fixture();f.workspaces.value.items=[{workspaceId:'ws',path:'/x',sessionIds:['a']}];
  f.services.sessions.create=()=>Promise.resolve('fresh');
  f.services.uiWorkspace.openSession=()=>{throw new Error('navigation failure');};
  f.controller.newSession();await new Promise(r=>setTimeout(r,0));
  assert.equal(f.controller.snapshot().ids.includes('fresh'),false,'a failed switch must not strand a tab');
  assert.equal(f.controller.snapshot().active,'a');
  f.controller.dispose();
});
test('newSession can navigate an id the list projection has not published yet',async()=>{
  const f=fixture();f.workspaces.value.items=[{workspaceId:'ws',path:'/x',sessionIds:['a']}];
  f.services.sessions.create=()=>Promise.resolve('fresh');
  f.services.uiWorkspace.openSession=id=>{
    f.calls.push(['open',id]);
    Object.values(f.list.value.byId).forEach(row=>delete row.retainedBy.mainView);
    f.list.value.byId[id]={id,displayTitle:'',blank:true,retainedBy:{mainView:1}};
    f.list.emit();
  };
  f.controller.newSession();await new Promise(r=>setTimeout(r,0));
  const s=f.controller.snapshot();
  assert.equal(s.ids.includes('fresh'),true,'the host can switch by id before the row is listed');
  assert.equal(s.active,'fresh');f.controller.dispose();
});
test('newSession holds its tab while the list projection catches up',async()=>{
  const f=fixture();f.workspaces.value.items=[{workspaceId:'ws',path:'/x',sessionIds:['a']}];
  f.services.sessions.create=()=>Promise.resolve('fresh');
  f.services.uiWorkspace.openSession=id=>{
    f.calls.push(['open',id]);
    setTimeout(()=>{
      Object.values(f.list.value.byId).forEach(row=>delete row.retainedBy.mainView);
      f.list.value.byId[id]={id,displayTitle:'',blank:true,retainedBy:{mainView:1}};
      f.list.emit();
    },5);
  };
  f.controller.newSession();
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(f.controller.snapshot().ids.includes('fresh'),true,'the explicit + tab must survive the projection gap');
  await new Promise(resolve=>setTimeout(resolve,20));
  const s=f.controller.snapshot();
  assert.equal(s.ids.includes('fresh'),true);
  assert.equal(s.active,'fresh');
  f.controller.dispose();
});
test('+ twice creates two separate blank tabs, like repeated Ctrl+T',async()=>{
  const f=fixture();
  f.workspaces.value.items=[{workspaceId:'ws',path:'/x',sessionIds:['a']}];
  let created=0;
  f.services.sessions.create=async({workspaceId})=>{
    assert.equal(workspaceId,'ws');
    const id='fresh'+(++created);
    f.list.value.byId[id]={id,blank:true,displayTitle:'',retainedBy:{}};
    f.workspaces.value.items=[{workspaceId:'ws',path:'/x',sessionIds:[id]}];
    f.list.emit();return id;
  };
  const tick=()=>new Promise(r=>setTimeout(r,0));
  f.controller.newSession();await tick();
  assert.equal(f.controller.snapshot().active,'fresh1');
  f.controller.newSession();await tick();
  const s=f.controller.snapshot();
  assert.deepEqual(plain(s.ids),['a','fresh1','fresh2']);
  assert.equal(s.active,'fresh2');assert.equal(created,2,'two real sessions, not one reused draft');
  f.controller.dispose();
});
test('reopen and reorder preserve identity and active selection',()=>{
  const f=fixture();f.controller.open('b');f.controller.open('c');f.controller.reorder('c','a');assert.deepEqual(plain(f.controller.snapshot().ids),['c','a','b']);
  f.controller.move('c',1);assert.deepEqual(plain(f.controller.snapshot().ids),['a','c','b']);assert.equal(f.controller.move('a',-1),false);
  f.controller.close('a');f.controller.reopen();assert.ok(f.controller.snapshot().ids.includes('a'));f.controller.dispose();
});
test('undo-close restores the newest tab first, back into its original slot',()=>{
  const f=fixture();f.controller.open('b');f.controller.open('c');
  f.controller.close('b');assert.deepEqual(plain(f.controller.snapshot().ids),['a','c']);
  f.controller.close('c');assert.deepEqual(plain(f.controller.snapshot().ids),['a']);
  f.controller.reopen();assert.deepEqual(plain(f.controller.snapshot().ids),['a','c']);
  assert.equal(f.controller.snapshot().active,'c','a reopened tab becomes active');
  f.controller.reopen();assert.deepEqual(plain(f.controller.snapshot().ids),['a','b','c']);
  assert.equal(f.controller.snapshot().active,'b');f.controller.dispose();
});
test('undo-close keeps a tab at its leftmost slot, skips deleted tabs and manual reopens',()=>{
  const f=fixture();f.controller.open('b');f.controller.open('c');
  f.controller.close('a');f.controller.close('b');assert.deepEqual(plain(f.controller.snapshot().ids),['c']);
  f.controller.reopen();assert.deepEqual(plain(f.controller.snapshot().ids),['b','c']);
  f.controller.reopen();assert.deepEqual(plain(f.controller.snapshot().ids),['a','b','c']);
  assert.equal(f.controller.reopen(),false,'the stack is empty after a full undo');
  f.controller.close('b');f.controller.open('b');assert.equal(f.controller.reopen(),false,'a tab reopened by hand is no longer undoable');
  f.controller.close('a');delete f.list.value.byId.a;assert.equal(f.controller.reopen(),false,'a deleted session must not come back as a phantom tab');
  assert.deepEqual(plain(f.controller.snapshot().ids),['c','b']);f.controller.dispose();
});
test('undo-close selects a tab the reopened window is already showing',()=>{
  const f=fixture({raw:'{"version":1,"ids":["b"],"active":"b"}'});
  f.services.shortcuts={closeWindow(){return Promise.resolve();}};f.window.dshDesktop={keyboard:{}};
  delete f.list.value.byId.a;f.list.emit();assert.deepEqual(plain(f.controller.snapshot().ids),['b']);
  f.controller.close('b');assert.deepEqual(plain(f.controller.snapshot().ids),[]);
  // Reopening the window leaves the closed session as the main view; openSession is a no-op and
  // publishes nothing, so the undo has to clear `suppressed` and sync on its own.
  f.services.uiWorkspace.openSession=id=>{f.calls.push(['open',id]);};
  assert.equal(f.controller.reopen(),true);
  assert.deepEqual(plain(f.controller.snapshot().ids),['b']);
  assert.equal(f.controller.snapshot().active,'b');
  f.controller.dispose();
});
test('a failed undo leaves the tab in the recently closed stack',()=>{
  const f=fixture();f.controller.open('b');f.controller.close('b');
  const open=f.services.uiWorkspace.openSession;
  f.services.uiWorkspace.openSession=()=>{throw new Error('nope');};
  assert.equal(f.controller.reopen(),false);
  assert.deepEqual(plain(f.controller.snapshot().ids),['a']);
  f.services.uiWorkspace.openSession=open;
  assert.equal(f.controller.reopen(),true);
  assert.deepEqual(plain(f.controller.snapshot().ids),['a','b']);f.controller.dispose();
});
test('deleting the session on screen hands the selection to its neighbour and never mints a blank',async()=>{
  // Deleting the current session makes the host clear the main view (`clearMain`), so nothing
  // holds `mainView` any more and `current(list)` returns null while the host still renders an
  // empty 新会话 page. The host owns that draft; the strip must not manufacture a session for it.
  const f=fixture({raw:'{"version":1,"ids":["a","b","c"],"active":"a"}',handoffDelay:0});
  delete f.list.value.byId.a;f.list.emit();
  // The active tab is held for the (zero-length) confirmation window, then A hands off right.
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(f.calls.some(c=>c[0]==='new'),false,'no blank session may be created');
  assert.equal(f.controller.snapshot().active,'b','the right neighbour takes over');
  assert.deepEqual(plain(f.controller.snapshot().ids),['b','c'],'only the remaining tabs survive');
  assert.equal(f.calls.filter(c=>c[0]==='new').length,0);
  f.controller.dispose();
});
test('a handoff removes the tab even when navigation publishes no list event',async()=>{
  const f=fixture({raw:'{"version":1,"ids":["a","b","c"],"active":"a"}',handoffDelay:0});
  // Real host navigation normally emits a list publish; a no-op publish must not leave the
  // strip holding a dead tab or a dead `active` id.
  f.services.uiWorkspace.openSession=id=>{f.calls.push(['open',id]);};
  delete f.list.value.byId.a;f.list.emit();
  await new Promise(resolve=>setTimeout(resolve,0));
  const s=f.controller.snapshot();
  assert.deepEqual(plain(s.ids),['b','c']);
  assert.equal(s.active,null,'the dead id must not remain selected');
  assert.equal(f.calls.some(c=>c[0]==='open'&&c[1]==='b'),true,'the right neighbour is still navigated');
  f.controller.dispose();
});
test('deleting the last active tab falls back to the left neighbour',async()=>{
  const f=fixture({raw:'{"version":1,"ids":["a","b","c"],"active":"c"}',handoffDelay:0});
  delete f.list.value.byId.c;f.list.emit();
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.deepEqual(plain(f.controller.snapshot().ids),['a','b']);
  assert.equal(f.controller.snapshot().active,'b');
  f.controller.dispose();
});
test('deleting the only tab leaves an empty strip without closing or minting',async()=>{
  const f=fixture({raw:'{"version":1,"ids":["a"],"active":"a"}',handoffDelay:0});
  let closed=0;f.services.shortcuts={closeWindow(){closed++;return Promise.resolve();}};f.window.dshDesktop={keyboard:{}};
  delete f.list.value.byId.a;f.list.emit();
  await new Promise(resolve=>setTimeout(resolve,0));
  const s=f.controller.snapshot();
  assert.deepEqual(plain(s.ids),[]);assert.equal(s.active,null);
  assert.equal(closed,0,'deleting a session is not closing its window');
  assert.equal(f.calls.some(c=>c[0]==='new'),false,'no replacement blank');
  f.controller.dispose();
});
test('archiving the active session hands off and does not leave a ghost selected',async()=>{
  const f=fixture({raw:'{"version":1,"ids":["a","b","c"],"active":"b"}',handoffDelay:0});
  f.workspaces.value.archivedSessionIds=['b'];f.workspaces.emit();
  await new Promise(resolve=>setTimeout(resolve,0));
  const s=f.controller.snapshot();
  assert.deepEqual(plain(s.ids),['a','c']);
  assert.equal(s.active,'c');
  f.controller.dispose();
});
test('a transient projection miss is held instead of costing the tab',async()=>{
  const f=fixture({raw:'{"version":1,"ids":["a","b","c"],"active":"b"}',handoffDelay:20});
  const opensBefore=f.calls.filter(c=>c[0]==='open').length;
  delete f.list.value.byId.b;f.list.emit();
  // The row comes back on the next projection, before the confirmation window expires.
  await new Promise(resolve=>setTimeout(resolve,5));
  f.list.value.byId.b={id:'b',displayTitle:'B',blank:false,running:false,retainedBy:{mainView:1}};
  f.list.emit();
  await new Promise(resolve=>setTimeout(resolve,30));
  const s=f.controller.snapshot();
  assert.deepEqual(plain(s.ids),['a','b','c']);
  assert.equal(s.active,'b');
  assert.equal(f.calls.filter(c=>c[0]==='open').length,opensBefore,'no neighbour switch for a transient miss');
  f.controller.dispose();
});
test('closing the last tab on desktop does not readd it to the strip',async()=>{
  const f=fixture({raw:'{"version":1,"ids":["a"],"active":"a"}'});
  f.services.shortcuts={closeWindow(){return Promise.resolve();}};f.window.dshDesktop={keyboard:{}};
  f.controller.close('a');
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.deepEqual(plain(f.controller.snapshot().ids),[]);
  assert.equal(f.controller.snapshot().active,null);
  f.controller.dispose();
});
test('a refused window close restores the last tab',async()=>{
  const f=fixture({raw:'{"version":1,"ids":["a"],"active":"a"}'});
  f.services.shortcuts={closeWindow(){return Promise.reject(new Error('refused'));}};f.window.dshDesktop={keyboard:{}};
  f.controller.close('a');
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.deepEqual(plain(f.controller.snapshot().ids),['a']);
  assert.equal(f.controller.snapshot().active,'a');
  assert.equal(f.controller.snapshot().notice,f.controller.words().failed);
  assert.ok(f.controller.diagnostics().adoptions.some(x=>x.source==='closeWindow:restore'),'the restore is in the trace');
  f.controller.dispose();
});
test('archived session is not navigated; host deletion and archive prune tabs',()=>{
  const f=fixture({raw:'{"version":1,"ids":["a","b","c"],"active":"a"}'});f.workspaces.value.archivedSessionIds=['b'];f.workspaces.emit();
  assert.equal(f.controller.open('b'),false);assert.equal(f.calls.some(c=>c[0]==='open'&&c[1]==='b'),false);
  delete f.list.value.byId.c;f.list.emit();assert.equal(f.controller.snapshot().ids.includes('c'),false);f.controller.dispose();
});
test('cross-window storage updates never change native current session',()=>{
  const f=fixture();f.controller.external('{"version":1,"enabled":true,"ids":["b","a"],"active":"b"}');
  assert.equal(f.controller.snapshot().active,'a');assert.equal(f.calls.some(c=>c[0]==='open'),false);assert.deepEqual(plain(f.controller.snapshot().ids),['b','a']);f.controller.dispose();
});
test('native view preserves draft ownership, survives private storage errors, and restores',()=>{
  const f=fixture();f.storage.setItem=()=>{throw Error('quota');};f.controller.setEnabled(false);assert.equal(f.controller.snapshot().enabled,false);assert.equal(f.refs[0].released,false);
  f.controller.setEnabled(true);assert.equal(f.controller.snapshot().enabled,true);assert.ok(f.refs.some(r=>!r.released));f.controller.dispose();
});
test('ready or navigation failure degrades to a notice without stopping native UI',async()=>{
  const f=fixture({rejectReady:true,failOpen:true});await Promise.resolve();assert.equal(f.controller.snapshot().notice,'Session unavailable');
  assert.equal(f.controller.open('b'),false);assert.equal(f.controller.snapshot().notice,'Could not open session');f.controller.dispose();
});
test('status projection includes completion and reconnect baseline without duplicate retains',()=>{
  const f=fixture();f.controller.open('b');f.status.value.set('a',{running:false,completionUnread:true});f.status.emit();assert.equal(f.controller.status('a'),'done');
  const count=f.calls.filter(c=>c[0]==='retain').length;f.list.emit();f.list.emit();assert.equal(f.calls.filter(c=>c[0]==='retain').length,count);f.controller.dispose();
});
test('dispose releases each reference once and removes every observable subscription',()=>{
  const f=fixture();f.controller.open('b');f.controller.dispose();f.controller.dispose();assert.ok(f.refs.every(r=>r.released));
  for(const observable of [f.list,f.status,f.workspaces,f.panel])assert.equal(observable.listeners.size,0);
});
test('implementation forbids client cloning, sidebar replacement, global keys and unscoped CSS',()=>{
  assert.doesNotMatch(source,/createElement\(['"]iframe|<iframe|window\.open\(|sidebarRight\.|name:\s*['"](?:rightbar|sidebar|root|main)['"]/);
  // No global keydown except the one deliberate Cmd/Ctrl+W close, which must keep the IME guard.
  assert.doesNotMatch(source,/window\.addEventListener\(['"]keydown/);
  assert.match(source,/document\.addEventListener\(['"]keydown['"],onGlobalShortcut,true\)/);
  assert.match(source,/e\.isComposing\|\|e\.keyCode===229/);
  const {plugin}=load();assert.doesNotMatch(plugin.CSS,/[A-Za-z0-9_]{6,}_(?:root|header|frame)/);assert.match(plugin.CSS,/-webkit-app-region:no-drag/);
});
function mounted(setup,opts){const f=fixture(opts);f.controller.dispose();const dom=domFixture();
  // The strip reads window.localStorage. Back the DOM's storage with the fixture's map always,
  // not only when a test seeds tabs: the start-up preference is written through the same object,
  // and a no-op stub would silently drop it.
  dom.extra.window.localStorage={getItem:k=>f.values.get(k)||null,setItem:(k,v)=>{f.values.set(k,v);}};
  // The layout service's toggle is the host's only lever for the left column: model it against
  // the frame marker the plugin reads back, so a test can assert both halves of the contract.
  if(opts&&opts.frameToggle)f.services.layout.toggleSidebar=()=>{f.calls.push(['toggleSidebar']);dom.frame.toggleSidebar?.();};
  setup?.(dom);const {plugin,window}=load(dom.extra);const ctx=new TestContext(f.services,plugin.inject);plugin.apply(ctx);dom.flush();return {...f,dom,plugin,window,ctx};}
test('actual apply mounts only the center and leaves both native sidebar nodes intact',()=>{
  const f=mounted();assert.equal(f.dom.center.firstChild.getAttribute('data-dsh-session-tabs'),'');assert.equal(f.dom.native.getAttribute('data-dsh-session-tabs-main'),'');
  assert.equal(f.dom.left.textContent,'native left');assert.equal(f.dom.right.textContent,'native right');assert.deepEqual(f.dom.left.attrs,{'data-slot':'sidebar'});assert.deepEqual(f.dom.right.attrs,{'data-slot':'rightbar'});
  assert.equal(f.ctx.registrations[0].meta.name,'sidebar.footer.action');assert.equal(f.dom.doc.querySelectorAll('[data-dsh-session-tabs]').length,1);f.ctx.dispose();
});
test('actual apply is idempotent and dispose removes DOM, styles, listeners, observers and refs',()=>{
  const f=mounted();f.plugin.apply(f.ctx);assert.equal(f.ctx.cleanups.length,1);f.ctx.dispose();f.dom.flush();
  assert.equal(f.dom.doc.querySelectorAll('[data-dsh-session-tabs]').length,0);assert.equal(f.dom.doc.querySelectorAll('[data-plugin="dsh-session-tabs"]').length,0);
  assert.equal(f.dom.center.hasAttribute('data-dsh-session-tabs-column'),false);assert.equal(f.dom.native.hasAttribute('data-dsh-session-tabs-main'),false);assert.equal(f.window.__dshSessionTabs,undefined);
  assert.equal(f.ctx.registrations.length,0);assert.ok(f.dom.observers.every(o=>o.stopped));assert.equal(f.dom.window.listeners.get('storage').size,0);assert.equal(f.dom.doc.listeners.get('pointerdown')?.size||0,0);assert.equal(f.list.listeners.size,0);
});
test('native mode and global panels restore original center sizing and hide only the strip',()=>{
  const f=mounted();f.window.__dshSessionTabs.enable(false);f.dom.flush();assert.equal(f.dom.center.firstChild.hidden,true);assert.equal(f.dom.native.hasAttribute('data-dsh-session-tabs-main'),false);
  f.window.__dshSessionTabs.enable(true);f.panel.value.activePanelId='settings';f.panel.emit();f.dom.flush();assert.equal(f.dom.center.firstChild.hidden,true);
  f.panel.value.activePanelId=null;f.panel.emit();f.dom.flush();assert.equal(f.dom.center.firstChild.hidden,false);f.ctx.dispose();
});
test('own mutations do not schedule an observer-render loop, and keyboard events are IME guarded',()=>{
  const f=mounted(),host=f.dom.center.firstChild,button=host.querySelector('[data-dsst-action="open"]');
  f.dom.observers[0].fn([{target:host}]);assert.equal(f.dom.timers.size,0);
  f.dom.observers[0].fn([{target:f.dom.native}]);assert.equal(f.dom.timers.size,0,'streaming chat mutations should not remount the strip');
  const before=f.calls.length;host.dispatch('keydown',{target:button,key:'ArrowRight',isComposing:true,preventDefault(){throw Error('IME must not be captured');}});assert.equal(f.calls.length,before);
  assert.equal(f.dom.doc.listeners.has('keydown'),true,'the global close shortcut is installed');
  f.ctx.dispose();assert.equal(f.dom.doc.listeners.get('keydown').size,0,'and removed on dispose');
});
test('middle click closes a tab like Chrome, and its listener is removed on dispose',()=>{
  const f=mounted(),host=f.dom.center.firstChild;
  f.controller.open('b');f.controller.open('c');f.dom.flush();
  const cell=[...host.querySelectorAll('[data-dsst-tab]')].find(e=>e.getAttribute('data-dsst-tab')==='b');
  host.dispatch('auxclick',{target:cell,button:1,preventDefault(){}});f.dom.flush();
  assert.deepEqual(plain(f.window.__dshSessionTabs.snapshot().ids),['a','c']);
  f.ctx.dispose();assert.equal(host.listeners.get('auxclick')?.size||0,0);
});
test('global Cmd/Ctrl+T, W and Shift+T behave like browser tab keys, with IME and native guards',()=>{
  const f=mounted(),dom=f.dom;
  f.controller.open('b');
  let prevented=false;
  dom.dispatch(dom.doc,'keydown',{key:'w',metaKey:true,preventDefault(){prevented=true;}});
  assert.equal(prevented,true);
  assert.equal(f.window.__dshSessionTabs.snapshot().ids.includes('b'),false,'Cmd+W closed the active tab');
  const before=f.window.__dshSessionTabs.snapshot();
  dom.dispatch(dom.doc,'keydown',{key:'t',metaKey:true});
  const opened=f.window.__dshSessionTabs.snapshot();
  assert.equal(opened.ids.length,before.ids.length+1,'Cmd+T opens a fresh session tab');
  const fresh=opened.active;
  dom.dispatch(dom.doc,'keydown',{key:'t',metaKey:true,altKey:true});
  assert.equal(f.window.__dshSessionTabs.snapshot().ids.length,opened.ids.length,'Cmd+Alt+T stays with DSH on web');
  dom.dispatch(dom.doc,'keydown',{key:'w',metaKey:true});
  assert.equal(f.window.__dshSessionTabs.snapshot().ids.includes(fresh),false,'Cmd+W closed the new tab');
  dom.dispatch(dom.doc,'keydown',{key:'T',metaKey:true,shiftKey:true});
  assert.equal(f.window.__dshSessionTabs.snapshot().ids.includes(fresh),true,'Cmd+Shift+T reopened it');
  f.controller.open('c');
  dom.dispatch(dom.doc,'keydown',{key:'w',ctrlKey:true,isComposing:true});
  assert.equal(f.window.__dshSessionTabs.snapshot().ids.includes('c'),true,'IME composition is untouched');
  dom.dispatch(dom.doc,'keydown',{key:'w',metaKey:true,altKey:true});
  assert.equal(f.window.__dshSessionTabs.snapshot().ids.includes('c'),true,'Cmd+Alt+W stays with DSH on web');
  f.window.__dshSessionTabs.enable(false);
  dom.dispatch(dom.doc,'keydown',{key:'w',metaKey:true});
  assert.equal(f.window.__dshSessionTabs.snapshot().ids.includes('c'),true,'native mode keeps the host shortcut');
  f.ctx.dispose();
});
test('conversation remount re-marks the flex body synchronously, before the coalesced refresh',()=>{
  const f=mounted(),dom=f.dom,conv=dom.main.firstChild;
  const old=dom.native,fresh=dom.doc.createElement('div');
  conv.append(fresh);old.remove();
  dom.observers[0].fn([{type:'childList',target:conv,removedNodes:[old],addedNodes:[fresh]}]);
  assert.equal(fresh.hasAttribute('data-dsh-session-tabs-main'),true,'the new body must be marked in the same microtask');
  assert.equal(old.hasAttribute('data-dsh-session-tabs-main'),false);
  f.ctx.dispose();
});
test('replacing chat with a global panel does not create a hidden-attribute observer loop',()=>{
  const f=mounted(),dom=f.dom,host=dom.center.firstChild,old=dom.native;
  let hidden=host.hidden,writes=0;const mutations=[];
  // Like a browser, assigning HTMLElement.hidden queues an attribute mutation even if unchanged.
  Object.defineProperty(host,'hidden',{get:()=>hidden,set:value=>{hidden=!!value;writes++;mutations.push({type:'attributes',attributeName:'hidden',target:host});}});
  try{
    f.panel.value.activePanelId='plugins';f.panel.emit();
    const page=dom.doc.createElement('div');dom.main.replaceChildren(page);
    dom.observers[0].fn([{type:'childList',target:dom.main,removedNodes:[old],addedNodes:[page]}]);
    dom.flush();
    for(let round=0;round<20&&mutations.length;round++)dom.observers[0].fn(mutations.splice(0));
    assert.equal(mutations.length,0,'own hidden mutations must settle instead of starving the renderer');
    assert.ok(writes<=2,'hiding a global panel must not repeatedly mount a detached chat body');
    assert.equal(host.hidden,true);assert.equal(page.hasAttribute('data-dsh-session-tabs-main'),false);
    f.panel.value.activePanelId=null;dom.main.replaceChildren(old);f.panel.emit();dom.flush();
    assert.equal(host.hidden,false);assert.equal(old.hasAttribute('data-dsh-session-tabs-main'),true);
  }finally{f.ctx.dispose();}
});
test('partial mount failure rolls back rather than blocking native UI',()=>{
  const f=fixture();f.controller.dispose();const dom=domFixture();dom.extra.window.getComputedStyle=()=>{throw Error('bad native structure');};
  const {plugin,window}=load(dom.extra);const ctx=new TestContext(f.services,plugin.inject);assert.doesNotThrow(()=>plugin.apply(ctx));dom.flush();
  assert.equal(window.__dshSessionTabs,undefined);assert.equal(dom.doc.querySelectorAll('[data-dsh-session-tabs]').length,0);assert.equal(f.list.listeners.size,0);assert.equal(ctx.warnings.length,1);
});
test('status, title and selection updates preserve tab nodes and focused controls',()=>{
  const f=mounted(),host=f.dom.center.firstChild,a=host.querySelector('[data-dsst-id="a"]'),plus=host.querySelector('[data-dsst-action="new"]');
  a.focus();f.status.value.set('a',{running:true});f.status.emit();f.dom.flush();
  assert.equal(host.querySelector('[data-dsst-id="a"]'),a);assert.equal(f.dom.doc.activeElement,a);
  f.list.value.byId.a.displayTitle='renamed';f.list.emit();f.dom.flush();assert.equal(a.textContent.includes('renamed'),true);
  host.dispatch('click',{target:plus});assert.equal(host.querySelector('[data-dsst-id="a"]'),a);
  // `+` opens a blank session, which earns a tab of its own while it is on screen.
  assert.equal(host.querySelector('[data-dsst-action="new"]'),plus);assert.equal(host.querySelectorAll('[data-dsst-tab]').length,2);
  assert.equal(f.window.__dshSessionTabs.snapshot().active.startsWith('new'),true);
  f.ctx.dispose();
});
test('removing options keeps native fallback and strip-local reopen, with IME guarding',()=>{
  const f=mounted(),host=f.dom.center.firstChild,plus=host.querySelector('[data-dsst-action="new"]');
  assert.equal(host.querySelector('[data-dsst-action="menu"]'),null);assert.equal(f.ctx.registrations[0].meta.id,'dsh-session-tabs:mode');
  host.dispatch('click',{target:plus});const blank=f.window.__dshSessionTabs.snapshot().active;
  assert.equal(f.window.__dshSessionTabs.snapshot().ids.includes(blank),true,'`+` must earn a tab while the blank is on screen');
  // Close a real tab, then confirm the global reopen shortcut still restores it, even with focus
  // on a strip button.
  const real=f.window.__dshSessionTabs.snapshot().ids[0];
  host.dispatch('click',{target:host.querySelectorAll('[data-dsst-action="close"]').find(b=>b.getAttribute('data-dsst-id')===real)});
  assert.equal(f.window.__dshSessionTabs.snapshot().ids.includes(real),false);
  f.dom.dispatch(plus,'keydown',{key:'T',metaKey:true,shiftKey:true,isComposing:true,preventDefault(){throw Error('IME must not be captured');}});
  assert.equal(f.window.__dshSessionTabs.snapshot().ids.includes(real),false);
  f.dom.dispatch(plus,'keydown',{key:'T',metaKey:true,shiftKey:true,preventDefault(){}});
  assert.equal(f.window.__dshSessionTabs.snapshot().ids.includes(real),true);assert.equal(f.dom.doc.listeners.has('keydown'),true);
  const list=host.querySelector('[role="tablist"]');f.ctx.dispose();assert.equal(list.listeners.get('scroll').size,0);
});
test('the host New Session button in the chrome seat is suppressed, its sidebar toggle is kept',()=>{
  // With the macOS sidebar collapsed the frame mounts `shell.leading`, whose occupant is the
  // host's own [sidebar toggle, New Session] pair. The strip already offers New Session, so that
  // row showed two `+` targets. Only the duplicate must go: the toggle is the sole way to reopen
  // a collapsed sidebar.
  let seat,hostNew,toggle;
  const f=mounted(dom=>{
    seat=dom.doc.createElement('div');seat.setAttribute('data-shell-leading','');
    // The real glyphs: the New Session icon is a bubble with a plus, the toggle is the panel rect.
    hostNew=dom.doc.createElement('button');hostNew.setAttribute('aria-label','新建会话');
    const bubble=dom.doc.createElement('svg');bubble.append(dom.doc.createElement('path'));
    bubble.firstChild.setAttribute('d','M8 5V11');
    hostNew.append(bubble);
    toggle=dom.doc.createElement('button');toggle.setAttribute('aria-label','展开侧栏');
    const panel=dom.doc.createElement('svg');panel.append(dom.doc.createElement('path'));
    panel.firstChild.setAttribute('d','M8 1.5V14.5');
    toggle.append(panel);
    seat.append(toggle,hostNew);dom.doc.body.append(seat);
  });
  assert.equal(hostNew.hasAttribute('data-dsh-session-tabs-native-hidden'),true,'the duplicate + must be hidden');
  assert.equal(toggle.hasAttribute('data-dsh-session-tabs-native-hidden'),false,'the sidebar toggle must stay usable');
  // The strip keeps its own New Session control.
  const plus=f.dom.center.firstChild.querySelector('[data-dsst-action="new"]');assert.equal(plus.hidden,false);
  // Native mode hands the whole row back to the host.
  f.window.__dshSessionTabs.enable(false);
  assert.equal(hostNew.hasAttribute('data-dsh-session-tabs-native-hidden'),false);
  f.window.__dshSessionTabs.enable(true);
  assert.equal(hostNew.hasAttribute('data-dsh-session-tabs-native-hidden'),true);
  f.ctx.dispose();
  assert.equal(hostNew.hasAttribute('data-dsh-session-tabs-native-hidden'),false,'disposal must restore the host control');
});
test('the strip reserves only the width the chrome seat still draws, not the host fixed band',()=>{
  // Hiding the duplicate `+` left the host's fixed 160px reservation in place, so the strip kept
  // a dead gap where that button used to be. The inset must follow the seat's live right edge.
  let seat,frame;
  const f=mounted(dom=>{
    frame=dom.doc.createElement('div');
    frame._rect={left:0,top:0,width:1200,height:600,right:1200,bottom:600};
    seat=dom.doc.createElement('div');seat.setAttribute('data-shell-leading','');
    // The seat sits at left:88px and holds the toggle (28px) plus 8px gap plus the 28px New
    // Session button, so its right edge lands at 88+28+8+28 = 152 before the hide.
    seat._rect={left:88,top:11,width:64,height:28,right:152,bottom:39};
    const toggle=dom.doc.createElement('button');
    const t=dom.doc.createElement('svg');t.append(dom.doc.createElement('path'));t.firstChild.setAttribute('d','M8 1.5V14.5');toggle.append(t);
    const hostNew=dom.doc.createElement('button');
    const b=dom.doc.createElement('svg');b.append(dom.doc.createElement('path'));b.firstChild.setAttribute('d','M8 5V11');hostNew.append(b);
    seat.append(toggle,hostNew);frame.append(seat);dom.doc.body.append(frame);
  });
  const host=f.dom.center.firstChild;
  // The seat still reports its full box, but only the toggle is drawn now, so the reservation is
  // re-derived from the seat's right edge rather than the host's 160px band.
  assert.equal(host.style.getPropertyValue('--dsst-leading'),'152px','the inset must come from the seat, not the fixed clearance');
  // The padding rule prefers the measured inset over the host value.
  const css=[...f.dom.doc.querySelectorAll('[data-plugin]')].map(n=>n.textContent).join('');
  assert.match(css,/var\(--dsst-leading,/,'the padding must prefer the measured inset');
  f.ctx.dispose();
});
test('the seat glyph keeps its square box while the strip owns the row, and only then',()=>{
  // The host's seat button is a 28px flex box with no size rule on its own svg. A theme that
  // forces svg height to auto (or a larger inherited font size) leaves it taller than wide, and
  // its top edge climbs into the active tab's corner arc — which reads as two icons overlapping
  // in the corner. The plugin pins the box, but only while it owns the row: native mode must
  // keep the host's own metrics, so the rule hangs off the column marker that is written exactly
  // while the strip is on screen.
  const f=mounted(dom=>{
    const frame=dom.doc.createElement('div');
    const seat=dom.doc.createElement('div');seat.setAttribute('data-shell-leading','');
    const toggle=dom.doc.createElement('button');toggle.append(dom.doc.createElement('svg'));
    seat.append(toggle);frame.append(seat);dom.doc.body.append(frame);
  });
  const {plugin}=f;
  const rule=plugin.CSS.match(/[^{}]*\[data-shell-leading\][^{]*\{[^}]*\}/);
  assert.ok(rule,'the seat glyph needs an explicit box');
  // :has() is the gate, not a class on the host: the seat belongs to the frame, not to the strip,
  // so the marker has to be read from an ancestor selector.
  assert.match(rule[0],/:has\(\[data-dsh-session-tabs-column\]\)/,'the pin must be gated on the strip owning the row');
  assert.match(rule[0],/width:16px/);assert.match(rule[0],/height:16px!important/,'the pin must outrank a theme rule');
  assert.match(rule[0],/flex:0 0 auto/,'the glyph must not be stretched or shrunk by the flex line');
  // The gate is live: mounting the strip writes the marker the selector keys off.
  assert.equal(f.dom.center.hasAttribute('data-dsh-session-tabs-column'),true);
  f.ctx.dispose();
  assert.equal(f.dom.center.hasAttribute('data-dsh-session-tabs-column'),false,'disposal must release the gate so native mode keeps the host metrics');
});
test('top panel controls relay native clicks, track native state and restore originals',()=>{
  let bottom,right,other,bottomClicks=0,rightClicks=0;
  const f=mounted(dom=>{
    bottom=dom.doc.createElement('button');bottom.setAttribute('data-dsh-bottom-toggle','');bottom.setAttribute('aria-label','展开底部面板');bottom.setAttribute('aria-pressed','false');bottom.append(dom.doc.createElement('svg'));
    bottom.addEventListener('click',()=>{bottomClicks++;bottom.setAttribute('aria-pressed','true');bottom.setAttribute('aria-label','收起底部面板');});
    right=dom.doc.createElement('button');right.setAttribute('data-sidebar-right-expand','');right.setAttribute('aria-label','打开右侧边栏');right.addEventListener('click',()=>rightClicks++);
    other=dom.doc.createElement('button');other.setAttribute('aria-label','其他操作');dom.native.append(bottom,right,other);
  });
  const host=f.dom.center.firstChild,b=host.querySelector('[data-dsst-action="bottom"]'),r=host.querySelector('[data-dsst-action="right"]');
  assert.equal(bottom.parentElement,f.dom.native);assert.equal(right.parentElement,f.dom.native);assert.equal(other.hasAttribute('data-dsh-session-tabs-native-hidden'),false);
  assert.equal(bottom.hasAttribute('data-dsh-session-tabs-native-hidden'),true);assert.notEqual(b.firstChild,bottom.firstChild);
  host.dispatch('click',{target:b});f.dom.flush();assert.equal(bottomClicks,1);assert.equal(b.getAttribute('aria-pressed'),'true');assert.equal(b.getAttribute('aria-label'),'收起底部面板');
  host.dispatch('click',{target:r});assert.equal(rightClicks,1);right.disabled=true;host.dispatch('click',{target:r});assert.equal(rightClicks,1);
  f.window.__dshSessionTabs.enable(false);assert.equal(bottom.hasAttribute('data-dsh-session-tabs-native-hidden'),false);assert.equal(right.hasAttribute('data-dsh-session-tabs-native-hidden'),false);
  f.window.__dshSessionTabs.enable(true);f.ctx.dispose();assert.equal(bottom.hasAttribute('data-dsh-session-tabs-native-hidden'),false);assert.equal(right.hasAttribute('data-dsh-session-tabs-native-hidden'),false);
});
test('panel proxies copy the whole glyph container so an inline rotation survives the clone',()=>{
  // dsh-better-sidebar draws the bottom toggle as the left-panel svg wrapped in a span whose
  // inline style carries rotate(-90deg). Cloning just the svg silently drops that rotation and
  // the proxy renders a sideways glyph — the exact symptom reported against 0.1.7-fork.1.
  let bottom,right;
  const f=mounted(dom=>{
    bottom=dom.doc.createElement('button');bottom.setAttribute('data-dsh-bottom-toggle','');bottom.setAttribute('aria-label','展开底部面板');
    const wrapper=dom.doc.createElement('span');wrapper.style.transform='rotate(-90deg)';wrapper.style.display='inline-flex';
    wrapper.append(dom.doc.createElement('svg'));bottom.append(wrapper);
    right=dom.doc.createElement('button');right.setAttribute('data-sidebar-right-expand','');right.setAttribute('aria-label','打开右侧边栏');
    right.append(dom.doc.createElement('svg'));dom.native.append(bottom,right);
  });
  const host=f.dom.center.firstChild,b=host.querySelector('[data-dsst-action="bottom"]'),r=host.querySelector('[data-dsst-action="right"]');
  const glyph=b.firstChild;
  assert.equal(glyph.tagName,'SPAN','the rotated wrapper, not the bare svg, must be cloned');
  assert.equal(glyph.style.transform,'rotate(-90deg)','dropping this transform is the reported bug');
  assert.ok(glyph.querySelector('svg'),'the wrapper still carries the native panel mark');
  assert.equal(r.firstChild.tagName,'SVG','a rotation-free glyph is still cloned as the svg itself');
  assert.notEqual(r.firstChild,right.firstChild);f.ctx.dispose();
});
test('expanded right sidebar keeps only its native edge toggle and restores the opener after collapse',()=>{
  let expand,collapse,domRef;
  const f=mounted(dom=>{
    domRef=dom;expand=dom.doc.createElement('button');expand.setAttribute('data-sidebar-right-expand','');expand.setAttribute('aria-label','打开右侧边栏');
    collapse=dom.doc.createElement('button');collapse.setAttribute('data-sidebar-right-toggle','');collapse.setAttribute('aria-label','收起右侧边栏');
    expand.addEventListener('click',()=>{expand.remove();dom.right.append(collapse);});
    collapse.addEventListener('click',()=>{collapse.remove();dom.native.append(expand);});dom.native.append(expand);
  });
  const host=f.dom.center.firstChild,proxy=host.querySelector('[data-dsst-action="right"]');
  assert.equal(proxy.hidden,false);host.dispatch('click',{target:proxy});f.dom.flush();
  assert.equal(proxy.hidden,true);assert.equal(collapse.parentElement,domRef.right);assert.equal(collapse.hasAttribute('data-dsh-session-tabs-native-hidden'),false);
  collapse.click();f.dom.observers[0].fn([{target:domRef.native,addedNodes:[expand]}]);f.dom.flush();assert.equal(proxy.hidden,false);
  f.window.__dshSessionTabs.enable(false);assert.equal(expand.hasAttribute('data-dsh-session-tabs-native-hidden'),false);
  f.ctx.dispose();assert.equal(collapse.hasAttribute('data-dsh-session-tabs-native-hidden'),false);
});
test('native panel attributes win over a stale opener and update without a tab render delay',()=>{
  let expand,panel;
  const f=mounted(dom=>{
    expand=dom.doc.createElement('button');expand.setAttribute('data-sidebar-right-expand','');expand.append(dom.doc.createElement('svg'));dom.native.append(expand);
    panel=dom.doc.createElement('div');panel.setAttribute('data-sidebar-right-panel','push');panel.setAttribute('data-sidebar-right-session','a');dom.right.append(panel);
  });
  const proxy=f.dom.center.firstChild.querySelector('[data-dsst-action="right"]');assert.equal(proxy.hidden,false);
  // While the opener is the live foreground control it is better-sidebar's measurement anchor:
  // it must be ghosted (laid out, invisible) rather than display:none, or that plugin's
  // blank-session dock measures 0x0 and lands on the traffic lights. Real Chromium check: with
  // the ghost the dock measured the opener's true rect instead of escaping to (88,4).
  assert.equal(expand.hasAttribute('data-dsh-session-tabs-native-hidden'),false,'the live opener must not be display:none — better-sidebar measures it');
  assert.equal(expand.hasAttribute('data-dsh-session-tabs-native-ghost'),true,'the live opener must stay measurable for better-sidebar');
  panel.setAttribute('data-sidebar-right-open','');f.dom.observers[0].fn([{type:'attributes',target:panel,attributeName:'data-sidebar-right-open'}]);
  assert.equal(proxy.hidden,true,'attribute handoff must sync immediately, before timers');
  assert.equal(expand.hasAttribute('data-dsh-session-tabs-native-hidden'),true,'stale native opener must not flash back');
  // Once the panel is open the corner anchor is the native collapse toggle — left in place by
  // this plugin — and the dock renders nothing while the panel is open. The ghost must go.
  assert.equal(expand.hasAttribute('data-dsh-session-tabs-native-ghost'),false,'a stale opener is no anchor; the ghost must go');
  f.ctx.dispose();
  assert.equal(expand.hasAttribute('data-dsh-session-tabs-native-ghost'),false,'disposal must release the ghost');
});
test('start-up collapse preference is parsed defensively and defaults to the host behaviour',()=>{
  const {plugin}=load();
  // Any unusable value falls back to "expanded": the host's own default, not an error.
  for(const raw of [null,undefined,'{','[]','{"version":2,"collapseSidebar":true}','{"version":1,"collapseSidebar":"yes"}'])assert.equal(plugin.parsePrefs(raw).collapseSidebar,false,'raw: '+raw);
  assert.equal(plugin.parsePrefs('{"version":1,"collapseSidebar":true}').collapseSidebar,true);
  assert.equal(plugin.parsePrefs({version:1,collapseSidebar:true}).collapseSidebar,true);
  assert.equal(plugin.parsePrefs(plugin.serialPrefs({version:1,collapseSidebar:true})).collapseSidebar,true);
});
test('boot collapse toggles an open column exactly once, and never re-collapses after a reload',()=>{
  // The host keeps the left column's width in memory only (`ui-layout`'s store `init` hard-codes
  // `sidebar: 280`), so every page load re-expands it and there is no setting to change that.
  // `ctx.layout.toggleSidebar()` is the only lever, and it is a blind toggle — so the plugin
  // reads the frame's `data-sidebar-collapsed` marker (absent = open) and toggles at most once.
  let toggles=0;
  const f=mounted(dom=>{
    // Model the host: the toggle flips the marker, and an open column is the boot state.
    dom.frame.toggleSidebar=()=>{toggles++;if(dom.frame.hasAttribute('data-sidebar-collapsed'))dom.frame.removeAttribute('data-sidebar-collapsed');else dom.frame.setAttribute('data-sidebar-collapsed','');};
  },{prefs:{collapseSidebar:true},frameToggle:true});
  assert.equal(toggles,1,'an open column must be collapsed on boot');
  assert.equal(f.dom.frame.hasAttribute('data-sidebar-collapsed'),true,'the marker must reflect the toggle');
  // A live patch reload re-applies the plugin: the column is now collapsed, so the second apply
  // must not spend another toggle (that would re-open it).
  f.plugin.apply(f.ctx);f.dom.flush();
  assert.equal(toggles,1,'a second apply must not toggle again');
  // A live patch reload re-evaluates the WHOLE bundle, resetting module scope. The marker must
  // therefore live on `window` — if it were module-scoped, a reload after the reader had opened
  // the column by hand would collapse it again.
  const reloaded=load(f.dom.extra);reloaded.plugin.apply(f.ctx);f.dom.flush();
  assert.equal(toggles,1,'a full bundle re-evaluation must not toggle again');
  assert.equal(f.window.__dshSessionTabsBootCollapsed,true,'the marker must survive module re-evaluation');
  f.ctx.dispose();
});
test('boot collapse is skipped when the column is already shut, and off by default',()=>{
  let toggles=0;
  const f=mounted(dom=>{
    dom.frame.setAttribute('data-sidebar-collapsed','');
    dom.frame.toggleSidebar=()=>{toggles++;dom.frame.removeAttribute('data-sidebar-collapsed');};
  },{prefs:{collapseSidebar:true},frameToggle:true});
  // Already collapsed (narrow viewport, or the reader's own click beat the plugin): the
  // preference is already satisfied, so no toggle is spent — and crucially none is wasted on
  // turning it back ON.
  assert.equal(toggles,0,'an already-collapsed column must not be toggled');
  f.ctx.dispose();
  const off=mounted(dom=>{dom.frame.toggleSidebar=()=>{toggles++;};},{frameToggle:true});
  assert.equal(toggles,0,'the preference defaults to the host behaviour (expanded)');
  assert.equal(off.window.__dshSessionTabs.snapshot().prefs.collapseSidebar,false);
  off.ctx.dispose();
});
test('boot collapse waits for a frame that commits late instead of toggling blind',()=>{
  // React commits the frame in the same pass that mounts the plugin, but a boot that measured
  // before it landed would see no frame at all. Treating that as "expanded" would spend a
  // toggle on a column nobody had seen yet; the boot retry waits for the frame to land.
  let toggles=0;let frame,root;
  const f=mounted(dom=>{
    frame=dom.frame;root=dom.doc.querySelector('#root');
    frame.toggleSidebar=()=>{toggles++;frame.setAttribute('data-sidebar-collapsed','');};
    frame.remove(); // the first pass sees no frame
    // The boot retry runs on the fixture's virtual clock, so the frame has to land on that clock
    // too — a real setTimeout here would still be pending when `flush()` drains the virtual queue.
    dom.extra.setTimeout(()=>root.append(frame),60);
  },{prefs:{collapseSidebar:true},frameToggle:true});
  f.dom.flush();
  assert.equal(toggles,1,'the late frame must be collapsed once it lands');
  assert.equal(frame.hasAttribute('data-sidebar-collapsed'),true,'the marker must reflect the toggle');
  f.ctx.dispose();
});
test('the footer toggle writes the preference and applies it immediately',()=>{
  const f=mounted();
  const slot=f.ctx.registrations.find(r=>r.meta.id==='dsh-session-tabs:boot');
  assert.ok(slot,'the start-up toggle must be registered in the sidebar footer');
  // The host exposes no setting for this, so the control is the only way to change it.
  assert.equal(slot.meta.name,'sidebar.footer.action');
  assert.equal(f.window.__dshSessionTabs.snapshot().prefs.collapseSidebar,false);
  assert.equal(f.window.__dshSessionTabs.collapseOnStart(true),true,'the preference must be writable');
  assert.equal(f.values.get('dsh-session-tabs.prefs.v1'),'{"version":1,"collapseSidebar":true}','it must persist');
  f.ctx.dispose();
});
test('collapse handoff reserves the right slot and disables only its placeholder until the native opener returns',()=>{
  let expand,panel,bottomClicks=0;
  const f=mounted(dom=>{
    const bottom=dom.doc.createElement('button');bottom.setAttribute('data-dsh-bottom-toggle','');bottom.addEventListener('click',()=>bottomClicks++);dom.native.append(bottom);
    expand=dom.doc.createElement('button');expand.setAttribute('data-sidebar-right-expand','');expand.append(dom.doc.createElement('svg'));dom.native.append(expand);
    panel=dom.doc.createElement('div');panel.setAttribute('data-sidebar-right-panel','push');panel.setAttribute('data-sidebar-right-session','a');dom.right.append(panel);
  });
  const host=f.dom.center.firstChild,proxy=host.querySelector('[data-dsst-action="right"]'),slot=proxy.parentElement;
  expand.remove();panel.setAttribute('data-sidebar-right-open','');f.dom.observers[0].fn([{type:'attributes',target:panel}]);assert.equal(proxy.hidden,true);
  panel.removeAttribute('data-sidebar-right-open');f.dom.observers[0].fn([{type:'attributes',target:panel}]);
  assert.equal(proxy.parentElement,slot);assert.equal(slot.hasAttribute('data-dsst-right-slot'),true);assert.equal(proxy.hidden,false);assert.equal(proxy.disabled,true);
  host.dispatch('click',{target:proxy});assert.equal(bottomClicks,0);assert.equal(host.querySelector('[data-dsst-action="bottom"]').disabled,false);
  f.dom.native.append(expand);f.dom.observers[0].fn([{type:'childList',target:f.dom.native,addedNodes:[expand]}]);
  assert.equal(proxy.disabled,false);assert.equal(proxy.hidden,false);f.ctx.dispose();
});
test('native panel sources ignore hidden retained session headers',()=>{
  let wrong=0,right=0;
  const f=mounted(dom=>{
    const old=dom.doc.createElement('div');old.setAttribute('hidden','');dom.native.append(old);
    for(const container of [old,dom.native]){
      const b=dom.doc.createElement('button');b.setAttribute('data-sidebar-right-expand','');b.addEventListener('click',()=>{if(container===old)wrong++;else right++;});container.append(b);
    }
  });
  const host=f.dom.center.firstChild;host.dispatch('click',{target:host.querySelector('[data-dsst-action="right"]')});assert.equal(right,1);assert.equal(wrong,0);f.ctx.dispose();
});
test('`+` earns a tab at once and keeps it after switching away, like Chrome',()=>{
  const f=fixture({raw:'{"version":1,"enabled":true,"ids":["a","b"],"active":"a"}'});
  // `+` navigates to a blank session: it is on screen, so the tab appears in the same sync.
  f.controller.newSession();
  const blank=f.controller.snapshot().active;assert.equal(f.controller.snapshot().ids.includes(blank),true,'`+` must produce a tab');
  assert.equal(f.list.value.byId[blank].blank,true);
  // Switching away does NOT retire it: a New Tab stays in a Chrome tab strip untouched.
  f.controller.open('b');assert.deepEqual(plain(f.controller.snapshot().ids),['a','b',blank]);
  f.controller.open('a');f.list.emit();
  assert.deepEqual(plain(f.controller.snapshot().ids),['a','b',blank],'later syncs must not retire it either');
  delete f.list.value.byId[blank];f.list.emit();
  assert.equal(f.controller.snapshot().ids.includes(blank),false,'only host removal retires a blank tab');
  f.controller.dispose();
});
test('blank-session retain never loops, on screen or after a switch',()=>{
  const f=fixture();let retains=0,releases=0;
  f.services.sessions.retain=(id,options)=>{retains++;const row=f.list.value.byId[id];row.retainedBy[options.source]=1;const r={id,released:false,ready:Promise.resolve(),release(){if(!r.released){r.released=true;releases++;}delete row.retainedBy[options.source];f.list.emit();}};return r;};
  f.controller.newSession();
  const blank=f.controller.snapshot().active;assert.equal(f.list.value.byId[blank].blank,true);
  f.controller.open('a');
  // Several unrelated notifications must not churn a retain/release cycle for the blank session.
  const before=retains;for(let i=0;i<5;i++)f.list.emit();
  assert.equal(retains-before<=1,true,'a retained blank must not be re-retained on every notification');
  assert.equal(releases,0,'an off-screen blank keeps its keepalive ref');
  assert.equal(f.controller.snapshot().ids.includes(blank),true,'an off-screen blank keeps its tab');
  f.controller.dispose();
});
test('pointer drag reorders live and a travelled press never selects',()=>{
  const f=mounted(),dom=f.dom,host=dom.center.firstChild;
  f.controller.open('b');f.controller.open('c');dom.flush();
  const cells=()=>host.querySelectorAll('[data-dsst-tab]');
  // Give the three tabs a left-to-right layout: 0-100, 100-200, 200-300.
  // The fixture lays the list out as a real flex row: 78 px tabs from x=20, so midpoints land
  // at 59 / 139 / 219. No hand-written rects, so the geometry the drag reads is the real one.
  const list=host.querySelector('[role="tablist"]');list._flowX=true;list._childWidth=78;list._rowHeight=40;list._rect={left:20,top:0,width:400,height:40};
  const layout=()=>{};
  const byId=id=>host.querySelector('[data-dsst-id="'+id+'"]').parentElement;
  layout();const a=byId('a'),c=byId('c');
  host.dispatch('pointerdown',{target:a.querySelector('[data-dsst-action="open"]'),button:0,pointerId:1,clientX:50,clientY:14});
  // A small wobble stays a press.
  dom.dispatch(a,'pointermove',{pointerId:1,clientX:54,clientY:15});assert.deepEqual(plain(f.window.__dshSessionTabs.snapshot().ids),['a','b','c']);
  // Past the midpoint of the second tab: it moves while the pointer is still down.
  dom.dispatch(a,'pointermove',{pointerId:1,clientX:150,clientY:14});dom.flush();layout();
  assert.deepEqual(plain(f.window.__dshSessionTabs.snapshot().ids),['b','a','c'],'the tab must move under the pointer, not on release');
  assert.equal(a.getAttribute('data-dragging'),'true');
  dom.dispatch(a,'pointermove',{pointerId:1,clientX:280,clientY:14});dom.flush();layout();
  assert.deepEqual(plain(f.window.__dshSessionTabs.snapshot().ids),['b','c','a']);
  dom.dispatch(a,'pointerup',{pointerId:1});
  assert.equal(a.hasAttribute('data-dragging'),false);
  // The click that follows the release (same task, before any timer) must not re-open the tab.
  const before=f.calls.filter(x=>x[0]==='open').length;
  host.dispatch('click',{target:a.querySelector('[data-dsst-action="open"]')});
  assert.equal(f.calls.filter(x=>x[0]==='open').length,before,'a drag must not be read as a selection');
  dom.flush();
  // A plain press still selects.
  const b=byId('b');
  host.dispatch('pointerdown',{target:b.querySelector('[data-dsst-action="open"]'),button:0,pointerId:2,clientX:50,clientY:14});
  host.dispatch('click',{target:b.querySelector('[data-dsst-action="open"]')});dom.flush();
  assert.equal(f.window.__dshSessionTabs.snapshot().active,'b');
  f.ctx.dispose();
});
test('no native drag is armed on the tabs, and a stray one is refused',()=>{
  const f=mounted(),dom=f.dom,host=dom.center.firstChild;
  const cell=host.querySelector('[data-dsst-tab]');
  // `draggable` would hand the gesture to the browser's HTML5 drag and stop pointermove.
  assert.equal(cell.hasAttribute('draggable'),false);
  let prevented=false;const ev={target:cell,preventDefault(){prevented=true;}};
  host.dispatch('dragstart',ev);assert.equal(prevented,true,'a native drag inside the strip must be refused');
  f.ctx.dispose();
});
test('the dragged cell moves in the same task as the pointer, not on the next render',()=>{
  const f=mounted(),dom=f.dom,host=dom.center.firstChild;
  f.controller.open('b');f.controller.open('c');dom.flush();
  const cells=()=>host.querySelectorAll('[data-dsst-tab]');
  // The fixture lays the list out as a real flex row: 78 px tabs from x=20, so midpoints land
  // at 59 / 139 / 219. No hand-written rects, so the geometry the drag reads is the real one.
  const list=host.querySelector('[role="tablist"]');list._flowX=true;list._childWidth=78;list._rowHeight=40;list._rect={left:20,top:0,width:400,height:40};
  const layout=()=>{};
  const order=()=>[...cells()].map(c=>c.getAttribute('data-dsst-tab'));
  const a=host.querySelector('[data-dsst-id="a"]').parentElement;
  layout();
  host.dispatch('pointerdown',{target:a.querySelector('[data-dsst-action="open"]'),button:0,pointerId:1,clientX:50,clientY:14});
  // No flush() on purpose: the DOM must already be reordered before any timer runs.
  // a starts at 20..98 and b at 100..178, so b's centre is 139: moving the pointer 50 px puts
  // a's right edge (148) past it, which is the half-covered threshold.
  dom.dispatch(a,'pointermove',{pointerId:1,clientX:100,clientY:14});
  assert.deepEqual(order(),['b','a','c'],'the cell must move synchronously, without waiting for the render timer');
  // The dragged tab must also follow the pointer, not sit still until it crosses a midpoint.
  assert.match(a.style.transform,/^translateX\(/,'the dragged cell must float onto the pointer');
  assert.deepEqual(plain(f.window.__dshSessionTabs.snapshot().ids),['b','a','c'],'state and DOM must agree');
  dom.dispatch(a,'pointermove',{pointerId:1,clientX:280,clientY:14});
  assert.deepEqual(order(),['b','c','a']);
  dom.dispatch(a,'pointerup',{pointerId:1});
  dom.flush();
  assert.deepEqual(order(),['b','c','a'],'a completed render must not undo the drag order');
  f.ctx.dispose();
});
test('the swap fires when half the neighbour is covered, not after a full tab-width',()=>{
  const f=mounted(),dom=f.dom,host=dom.center.firstChild;
  f.controller.open('b');f.controller.open('c');dom.flush();
  const list=host.querySelector('[role="tablist"]');list._flowX=true;list._childWidth=78;list._rowHeight=40;list._rect={left:20,top:0,width:400,height:40};
  const order=()=>[...host.querySelectorAll('[data-dsst-tab]')].map(c=>c.getAttribute('data-dsst-tab'));
  const a=host.querySelector('[data-dsst-id="a"]').parentElement;
  host.dispatch('pointerdown',{target:a.querySelector('[data-dsst-action="open"]'),button:0,pointerId:1,clientX:59,clientY:14});
  // a is 20..98, b is 100..178 (centre 139); the press is at 59, so a follows the pointer 1:1.
  // +35 px puts a at 55..133 — its right edge is still short of b's centre.
  dom.dispatch(a,'pointermove',{pointerId:1,clientX:94,clientY:14});
  assert.deepEqual(order(),['a','b','c'],'a must not swap before its right edge passes b\'s centre');
  // +42 px puts a at 62..140 — the right edge is past b's centre, half of b is covered.
  dom.dispatch(a,'pointermove',{pointerId:1,clientX:101,clientY:14});
  assert.deepEqual(order(),['b','a','c'],'a must swap once half of b is covered');
  // Dragging back uses the LEFT edge as the leading one. At x=59 a sits at 20..98 again, so its
  // left edge is well left of b's centre and it belongs in front of b once more.
  dom.dispatch(a,'pointermove',{pointerId:1,clientX:59,clientY:14});
  assert.deepEqual(order(),['a','b','c'],'dragging back must restore the original order');
  dom.dispatch(a,'pointerup',{pointerId:1});dom.flush();
  f.ctx.dispose();
});
test('the active-tab join tracks its tab while it is dragged, and stays placed on release',()=>{
  // Mounted with three remembered tabs so there is a real active tab to drag.
  const f=mounted(null,{raw:'{"version":1,"enabled":true,"ids":["a","b","c"],"active":"a"}'});
  const dom=f.dom,host=dom.center.firstChild;
  const list=host.querySelector('[role="tablist"]');list._flowX=true;list._childWidth=78;list._rowHeight=40;list._rect={left:20,top:7,width:400,height:40};
  const strip=host.querySelector('.dsst-strip');strip._rect={left:0,top:0,width:400,height:47};
  const join=host.querySelector('.dsst-join');
  // Geometry is assigned after mount, so re-place the join once the strip knows its box.
  dom.flush();f.window.__dshSessionTabs.enable(false);dom.flush();f.window.__dshSessionTabs.enable(true);dom.flush();
  // The mock DOM matches one attribute at a time, so resolve the active cell by filtering.
  const a=[...host.querySelectorAll('[data-dsst-tab]')].find(cell=>cell.getAttribute('data-active')==='true');
  assert.ok(a,'an active tab must exist');
  assert.equal(join.hidden,false,'the join is drawn under the active tab at rest');
  const pressX=a.getBoundingClientRect().left+20;
  host.dispatch('pointerdown',{target:a.querySelector('[data-dsst-action="open"]'),button:0,pointerId:1,clientX:pressX,clientY:14});
  dom.dispatch(a,'pointermove',{pointerId:1,clientX:pressX+51,clientY:14});dom.flush();
  assert.equal(a.getAttribute('data-dragging'),'true','the active tab must be the one being dragged');
  // The join belongs to the active tab, so while that tab is the one being dragged it travels
  // with it instead of being hidden or left behind.
  assert.equal(join.hidden,false,'the join stays drawn while its own tab is dragged');
  const cellBox=a.getBoundingClientRect(),stripBox=strip.getBoundingClientRect();
  const left=parseFloat(join.style.left),width=parseFloat(join.style.width);
  assert.equal(Number.isNaN(left),false,'the join must have a real left offset while dragging');
  assert.ok(Math.abs(left-(cellBox.left-stripBox.left))<1,'the join must track the dragged tab: '+left+' vs '+(cellBox.left-stripBox.left));
  assert.ok(Math.abs(width-cellBox.width)<1,'the join must keep the tab width: '+width+' vs '+cellBox.width);
  dom.dispatch(a,'pointerup',{pointerId:1});dom.flush();
  assert.equal(join.hidden,false,'release must keep the join placed');
  assert.equal(a.style.transform,'','release must drop the float');
  f.ctx.dispose();
});
test('a dragged tab is not highlighted: no lift shadow and no hover fill',()=>{
  const f=mounted(),dom=f.dom,host=dom.center.firstChild;
  f.controller.open('b');f.controller.open('c');dom.flush();
  const list=host.querySelector('[role="tablist"]');list._flowX=true;list._childWidth=78;list._rowHeight=40;list._rect={left:20,top:7,width:400,height:40};
  const a=host.querySelector('[data-dsst-id="a"]').parentElement;
  host.dispatch('pointerdown',{target:a.querySelector('[data-dsst-action="open"]'),button:0,pointerId:1,clientX:59,clientY:14});
  dom.dispatch(a,'pointermove',{pointerId:1,clientX:110,clientY:14});
  assert.equal(a.getAttribute('data-dragging'),'true');
  // The CSS contract, asserted on the injected stylesheet: the hover fill is suppressed and the
  // lift shadow is gone, because the pointer stays over the tab for the whole gesture.
  const {plugin}=load();
  const dragging = plugin.CSS.split('\n').find(line => line.startsWith('.dsst-tab[data-dragging=true]{'));
  assert.ok(dragging, 'the dragged-tab rule must exist');
  assert.equal(dragging.includes('box-shadow:none'), true, 'the lift shadow must be gone');
  assert.equal(dragging.includes('box-shadow:0 3px'), false, 'no shadow may remain');
  assert.ok(plugin.CSS.includes('.dsst-tab[data-dragging=true]::before{display:none!important;background:none!important}'), 'the hover fill must be suppressed while dragging');
  dom.dispatch(a,'pointerup',{pointerId:1});dom.flush();
  f.ctx.dispose();
});
