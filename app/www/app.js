const $=id=>document.getElementById(id);
const fmt=n=>(Number(n)||0).toLocaleString('en-PH',{minimumFractionDigits:2,maximumFractionDigits:2});
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pad=n=>String(n).padStart(2,'0');
// Local calendar date (YYYY-MM-DD). Never slice the UTC ISO string: in UTC+8 a 7am entry would land on yesterday.
const dkey=d=>{const x=new Date(d);return `${x.getFullYear()}-${pad(x.getMonth()+1)}-${pad(x.getDate())}`};
const today=()=>dkey(new Date());

/* ---- data on this device ---- */
const APP_VERSION='11.0.0',UPDATE_URL='https://cocopos.vercel.app';
let state=Core.emptyState(),meta={},me=null,products=[],movements=[],categories=[],users=[],txMode='out',busy=false,signupMode=false,broken='',newUpdate=null;
const pageLabels={dashboard:'Overview',inventory:'Inventory',stock:'Record stock',history:'Movement history',reports:'Daily summary',uploads:'Waiting to upload',settings:'Product & units settings',users:'Users & permissions'};
const CASHIER_PAGES=['stock','inventory','uploads'];
const isAdmin=()=>me?.role==='admin';
const active=()=>products.filter(p=>!p.removed);
// parents and sizes: a size is a product whose parent_id points at another product; a parent with sizes holds no stock itself
const hasKids=p=>products.some(c=>c.parent_id===p.id&&!c.removed);
const kidsOf=p=>active().filter(c=>c.parent_id===p.id);
const parentOf=p=>p.parent_id?products.find(x=>x.id===p.parent_id):null;
const label=p=>{const par=parentOf(p);return par?par.name+' · '+p.name:p.name};
const leaves=()=>active().filter(p=>!hasKids(p));// what stock can be recorded on
const isIn=m=>m.type==='Received'||(m.type==='Adjustment'&&m.dir==='IN');
const counted=()=>movements.filter(m=>!m.cancelled);// cancelled entries stay in the history but never count
const waiting=()=>state.entries.filter(e=>e.status==='waiting');
const when=d=>new Date(d).toLocaleString('en-PH',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
const syncBadge=m=>m.cancelled?' <span class="badge red">Cancelled</span>':m.up?'':' <span class="badge gold">Waiting</span>';
function toast(msg){const t=$('toast');t.textContent=msg;t.classList.add('show');clearTimeout(toast.t);toast.t=setTimeout(()=>t.classList.remove('show'),3500)}
function show(){products=[...state.products].sort((a,b)=>String(a.created_at).localeCompare(String(b.created_at))||a.id.localeCompare(b.id));movements=state.movements;categories=state.categories;renderAll()}
async function setMeta(m){await Store.save(null,m);Object.assign(meta,m)}
const ctx=()=>({user:{name:me.name,email:me.email,role:me.role},now:new Date(),uuid:()=>crypto.randomUUID()});
// run one rule on the device data and save it. The screen changes only after it was saved.
async function act(name,args){if(busy||!me)return false;busy=true;
 try{const changes=Core[name](state,args,ctx());await Store.save(changes);state=Core.apply(state,changes);show();scheduleBackup();return true}
 catch(e){alert(e.message);return false}finally{busy=false}}
function working(text){$('workingText').textContent=text||'';$('working').classList.toggle('show',!!text)}

/* ---- sign in / out ---- */
function showLogin(){me=null;clearMove();$('loginPass').value='';$('appRoot').style.display='none';$('login').style.display='flex';
 $('loginHint').textContent=meta.initialized?'Works without internet for anyone who has signed in on this device before.':'First time on this device: an Admin signs in with internet to copy the data here.'}
function loginMsg(t,good){$('loginMsg').textContent=t||'';$('loginMsg').style.color=good?'var(--forest)':''}
const UNAME=/^[a-z0-9_.-]{3,20}$/;
function setSignupMode(on){signupMode=on;$('signupEmailWrap').style.display=on?'':'none';$('loginEmail').required=on;$('loginUserLabel').textContent=on?'Choose a username':'Username';$('loginBtn').textContent=on?'Create account':'Sign in';$('signupToggle').textContent=on?'Back to sign in':'New here? Create an account';$('loginPass').autocomplete=on?'new-password':'current-password';loginMsg('')}
$('signupToggle').addEventListener('click',e=>{e.preventDefault();setSignupMode(!signupMode)});
$('loginForm').addEventListener('submit',async e=>{e.preventDefault();if(broken)return loginMsg(broken);
 const btn=$('loginBtn'),typed=$('loginUser').value.trim(),pw=$('loginPass').value;btn.disabled=true;loginMsg('');
 try{if(signupMode){const u=typed.toLowerCase();
   if(!UNAME.test(u))return loginMsg('Username must be 3-20 characters: letters, numbers, dot, dash or underscore.');
   if(pw.length<8)return loginMsg('Password must be at least 8 characters.');
   if(!navigator.onLine)return loginMsg('Creating an account needs internet.');
   await Cloud.signUp(u,pw,$('loginEmail').value.trim());setSignupMode(false);$('loginUser').value=u;loginMsg('Account created. An administrator must approve it before you can sign in.',true)}
  else{const account=await Cloud.signIn(typed,pw);
   if(!meta.initialized){
    if(account.role!=='admin'||!account.online)return loginMsg('The first sign-in on this device must be an Admin, with internet.');
    loginMsg('Copying the data to this device…',true);
    const d=await Cloud.download(),m={initialized:true,base:d.base,unacked:[],lastUpload:null};
    await Store.replaceAll(d.state,m);Object.assign(meta,m);state=d.state;loginMsg('')}
   await enterApp(account)}}
 catch(err){loginMsg(err.message||'Something went wrong. Try again.')}finally{btn.disabled=false}});
async function enterApp(account){me={id:account.id,email:account.email,role:account.role,name:account.name};
 await setMeta({currentUser:me.id});
 $('userLabel').textContent=me.name+' · '+(isAdmin()?'Admin':'Cashier');
 $('login').style.display='none';$('appRoot').style.display='';
 $('reportDate').value=today();applyRole();show();setTxMode('out');navigate('stock')}
async function signOut(){await setMeta({currentUser:null});await Cloud.signOut();showLogin()}
async function refreshRole(){if(!me)return;
 try{const role=await Cloud.currentRole(me.id);if(!role||!me||role===me.role)return;
  const acc=(await Store.accounts()).find(a=>a.id===me.id);
  if(role==='pending'){await Store.deleteAccount(me.id);await signOut();return loginMsg('Your account no longer has access.')}
  if(acc)await Store.saveAccount({...acc,role});
  alert('Your role was changed. Please sign in again.');await signOut()}catch(e){}}

function applyRole(){const c=!isAdmin();
 document.querySelectorAll('.nav button').forEach(b=>b.classList.toggle('hidden-by-role',c&&!CASHIER_PAGES.includes(b.dataset.page)));
 document.querySelectorAll('.admin-only').forEach(e=>e.classList.toggle('hidden-by-role',c));
 if(c&&txMode!=='out')setTxMode('out')}
function navigate(page){if(!isAdmin()&&!CASHIER_PAGES.includes(page)){alert('Cashier access is limited to Record stock, Inventory and Waiting to upload.');return}
 document.querySelectorAll('.page').forEach(p=>p.classList.toggle('active',p.id==='page-'+page));
 document.querySelectorAll('.nav button').forEach(b=>b.classList.toggle('active',b.dataset.page===page));
 $('pageTitle').textContent=pageLabels[page]||page;$('sidebar').classList.remove('mobile-open');
 if(page==='stock'&&!$('moveLines').children.length)addLine();
 renderAll();if(page==='users')loadUsers()}
document.querySelectorAll('.nav button').forEach(b=>b.addEventListener('click',()=>{navigate(b.dataset.page)}));
function toggleSidebar(){$('sidebar').classList.toggle('mobile-open')}
function closeModal(id){$(id).classList.remove('show')}

function setTxMode(m){if(m==='in'&&!isAdmin())return;const changed=m!==txMode;txMode=m;
 document.querySelectorAll('#txTabs button').forEach(b=>b.classList.toggle('active',b.dataset.mode===m));
 $('moveTitle').textContent=m==='in'?'Record stock received':'Record stock out';
 // a half-typed list never carries over from Stock out to Stock received
 if(changed){clearMove();addLine()}else updateMoveFields()}

function openInventoryGroup(group){$('lowStockOnly').checked=false;$('categoryFilter').value='';$('inventorySearch').value='';navigate('inventory');
 $(group==='lumber'?'inventoryLumberGroup':group==='items'?'inventoryNativeGroup':'inventoryOtherGroup').scrollIntoView({behavior:'smooth',block:'start'})}
function openLowStock(){$('lowStockOnly').checked=true;$('categoryFilter').value='';$('inventorySearch').value='';navigate('inventory')}
function openHistoryType(type){$('historyDate').value=today();$('historyType').value=type;$('historySearch').value='';navigate('history')}

const catRank=c=>c.name==='Coco lumber'?0:c.name==='Native products'?1:c.protected?2:3;
const sortedCats=()=>[...categories].sort((a,b)=>catRank(a)-catRank(b)||a.name.localeCompare(b.name));
const NEWCAT='__new__';
function fillCategorySelect(){const sel=$('productCategory'),cur=sel.value;sel.innerHTML=sortedCats().map(c=>`<option>${esc(c.name)}</option>`).join('')+`<option value="${NEWCAT}">+ New category…</option>`;if([...sel.options].some(o=>o.value===cur))sel.value=cur}
function catChanged(){const n=$('productCategory').value===NEWCAT;$('productCategoryNew').style.display=n?'':'none';if(n)$('productCategoryNew').focus();else $('productCategoryNew').value='';syncUnit()}
// the category the Admin means: the picked one, or the typed one (matched to an existing name, ignoring capitals)
function chosenCategory(){const v=$('productCategory').value;if(v!==NEWCAT)return v;
 const t=$('productCategoryNew').value.replace(/\s+/g,' ').trim(),hit=categories.find(c=>c.name.toLowerCase()===t.toLowerCase());return hit?hit.name:t}
function renderCategories(){if(!isAdmin())return;const act=active();
 const busy_=document.activeElement&&document.activeElement.id&&document.activeElement.id.startsWith('cat-');if(busy_)return;// don't wipe a name being typed
 $('categoryRows').innerHTML=sortedCats().map(c=>{const n=act.filter(p=>p.category===c.name).length;
  return c.protected?`<tr><td><span class="strong">${esc(c.name)}</span> <span class="badge">Built in</span></td><td>${n}</td><td></td></tr>`
  :`<tr><td><input id="cat-${c.id}" value="${esc(c.name)}" maxlength="40" style="width:230px;border:1px solid var(--line);border-radius:8px;padding:7px"></td><td>${n}</td><td><button class="btn-outline btn-sm" onclick="renameCategory('${c.id}')">Save name</button> <button class="btn-light btn-sm" style="color:#a33;border-color:#e8c6c2" onclick="deleteCategory('${c.id}')">Delete</button></td></tr>`}).join('')}
async function addCategory(){if(await act('addCategory',{name:$('newCategory').value})){$('newCategory').value='';toast('Category added.')}}
async function renameCategory(id){if(await act('renameCategory',{id,name:$('cat-'+id).value}))toast('Category renamed. Its products moved with it.');else renderCategories()}
async function deleteCategory(id){const c=categories.find(x=>x.id===id);if(!c||!confirm(`Delete the category "${c.name}"? This cannot be undone.`))return;
 if(await act('deleteCategory',{id}))toast('Category deleted.')}
function renderAll(){if(!me)return;fillCategorySelect();renderCategories();renderUsers();renderDashboard();renderInventory();renderHistory();renderReport();renderUnitRows();refreshLines();renderUploads();renderDeviceData();
 $('todayLabel').textContent=new Date().toLocaleDateString('en-PH',{weekday:'long',month:'long',day:'numeric',year:'numeric'})}

function renderDashboard(){const act=leaves(),td=today();
 const todayMoves=counted().filter(m=>dkey(m.date)===td);
 const sum=cat=>act.filter(p=>p.category===cat).reduce((a,p)=>a+p.stock,0);
 $('statLumber').textContent=fmt(sum('Coco lumber'));$('statNative').textContent=fmt(sum('Native products'));
 // each unit is shown on its own: board feet and items must never be added together
 const todayBy=(id,type)=>{const by={};todayMoves.filter(m=>m.type===type).forEach(m=>{by[m.unit]=(by[m.unit]||0)+m.qty});
  $(id).textContent=Object.entries(by).map(([u,q])=>fmt(q)+' '+u).join(' · ')||'0.00';$(id).classList.toggle('sm',Object.keys(by).length>1)};
 todayBy('statSold','Sold');todayBy('statIn','Received');
 $('statLow').textContent=act.filter(p=>p.stock<=p.reorder).length;
 const sorted=[...movements].sort((a,b)=>b.date.localeCompare(a.date)).slice(0,5);
 $('recentRows').innerHTML=sorted.map(m=>`<tr><td>${new Date(m.date).toLocaleTimeString('en-PH',{hour:'2-digit',minute:'2-digit'})}<div class="small-note">${new Date(m.date).toLocaleDateString('en-PH')}</div></td><td><span class="strong">${esc(m.product)}</span><div class="small-note">${esc(m.note||'—')}</div></td><td>${typeBadge(m.type)}${syncBadge(m)}</td><td>${fmt(m.qty)} ${esc(m.unit)}</td><td>${esc(m.user)}</td></tr>`).join('')||'<tr><td colspan="5"><div class="empty">No stock movements yet.</div></td></tr>';
 const rank=p=>p.category==='Coco lumber'?0:p.category==='Native products'?1:2;
 const snapshot=[...act].sort((a,b)=>rank(a)-rank(b)).slice(0,8);
 $('snapshotRows').innerHTML=snapshot.map(p=>`<tr class="section-link" onclick="openInventoryGroup('${p.category==='Coco lumber'?'lumber':p.category==='Native products'?'items':'other'}')"><td><span class="strong">${esc(label(p))}</span><div class="small-note">${esc(p.category)}</div></td><td>${esc(p.category)}</td><td><span class="strong">${fmt(p.stock)} ${esc(p.unit)}</span></td><td>${stockStatus(p)}</td></tr>`).join('')||'<tr><td colspan="4"><div class="empty">No products yet.</div></td></tr>'}
function typeBadge(t){const cls=t==='Sold'?'':t==='Received'?'blue':t==='Returned to supplier'?'red':'gold';return `<span class="badge ${cls}">${esc(t)}</span>`}
function stockStatus(p){return p.stock<=0?'<span class="badge red">Out of stock</span>':p.stock<=p.reorder?'<span class="badge gold">Low stock</span>':'<span class="badge">In stock</span>'}
function inventoryRow(p,other=false,child=false){return `<tr><td>${child?`<span style="padding-left:22px">↳ ${esc(p.name)}</span>`:`<span class="strong">${esc(p.name)}</span>`}</td>${other?`<td>${esc(p.category)}</td>`:''}<td><span class="strong">${fmt(p.stock)}</span></td><td>${esc(p.unit)}</td><td>${stockStatus(p)}</td></tr>`}
function parentRow(p,other){const ks=kidsOf(p),tot=ks.reduce((a,k)=>a+k.stock,0);return `<tr style="background:#faf6ef"><td><span class="strong">${esc(p.name)}</span> <span class="badge">${ks.length} size${ks.length===1?'':'s'}</span></td>${other?`<td>${esc(p.category)}</td>`:''}<td><span class="strong">${fmt(tot)}</span></td><td>${esc(p.unit)}</td><td></td></tr>`}
// group = the sizes/products that pass the filters; parents are drawn above their sizes
function inventoryRows(group,other){const vis=new Set(group.map(p=>p.id)),out=[];
 for(const p of active()){if(p.parent_id)continue;
  if(hasKids(p)){const ks=kidsOf(p).filter(k=>vis.has(k.id));if(!ks.length)continue;out.push(parentRow(p,other));ks.forEach(k=>out.push(inventoryRow(k,other,true)))}
  else if(vis.has(p.id))out.push(inventoryRow(p,other))}
 return out.join('')}
function renderInventory(){const act=active(),q=($('inventorySearch').value||'').toLowerCase(),cat=$('categoryFilter').value||'',low=$('lowStockOnly').checked;
 const cats=[...new Set(act.map(p=>p.category))];
 $('categoryFilter').innerHTML='<option value="">All categories</option>'+cats.map(c=>`<option value="${esc(c)}" ${c===cat?'selected':''}>${esc(c)}</option>`).join('');
 const filtered=leaves().filter(p=>(!cat||p.category===cat)&&(!low||p.stock<=p.reorder)&&`${label(p)} ${p.category}`.toLowerCase().includes(q));
 const lumber=filtered.filter(p=>p.category==='Coco lumber'),native=filtered.filter(p=>p.category==='Native products'),other=filtered.filter(p=>!['Coco lumber','Native products'].includes(p.category));
 $('inventoryLumberRows').innerHTML=inventoryRows(lumber,false)||'<tr><td colspan="4"><div class="empty">No coco lumber products match.</div></td></tr>';
 $('inventoryNativeRows').innerHTML=inventoryRows(native,false)||'<tr><td colspan="4"><div class="empty">No native products match.</div></td></tr>';
 $('inventoryOtherRows').innerHTML=inventoryRows(other,true)||'<tr><td colspan="5"><div class="empty">No other products match.</div></td></tr>';
 $('lumberGroupTotal').textContent=fmt(act.filter(p=>p.category==='Coco lumber').reduce((a,p)=>a+p.stock,0))+' BF';
 $('nativeGroupTotal').textContent=fmt(act.filter(p=>p.category==='Native products').reduce((a,p)=>a+p.stock,0))+' items';
 $('otherGroupTotal').textContent=other.length+' product types';
 $('inventoryLumberGroup').style.display=(cat&&cat!=='Coco lumber')?'none':'';
 $('inventoryNativeGroup').style.display=(cat&&cat!=='Native products')?'none':'';
 $('inventoryOtherGroup').style.display=(cat&&['Coco lumber','Native products'].includes(cat))?'none':''}

/* ---- stock out / stock received: one list of items, saved together ---- */
function productOptions(){return leaves().map(p=>`<option value="${esc(p.id)}">${esc(label(p))} · ${fmt(p.stock)} ${esc(p.unit)} in stock</option>`).join('')}
// the quantity starts empty on purpose: a second tap on Save must not record anything
function addLine(){const div=document.createElement('div');div.className='item-line';
 const dim=(cls,text,hint)=>`<div class="field f-dim dimensions"><label>${text}</label><input class="${cls}" type="number" inputmode="decimal" min="0" step="any" placeholder="${hint}" oninput="updateTotals()"></div>`;
 div.innerHTML=`<div class="field f-prod"><label>Product</label><select class="il-product" onchange="updateLineFields(this.closest('.item-line'));updateTotals()">${productOptions()}</select></div>${dim('il-thick','Thickness (in)','2')}${dim('il-width','Width (in)','2')}${dim('il-length','Length (ft)','8')}<div class="field f-n"><label class="il-qty-label">Quantity</label><input class="il-qty" type="number" inputmode="decimal" min="0" step="any" placeholder="Enter quantity" oninput="updateTotals()"></div><div class="line-bf">Board feet: <span class="il-bf">—</span></div><button type="button" class="btn-light btn-sm f-rm" onclick="this.closest('.item-line').remove();updateTotals()" aria-label="Remove item">✕ Remove</button>`;
 $('moveLines').appendChild(div);updateLineFields(div);updateTotals()}
function refreshLines(){const opts=productOptions();document.querySelectorAll('.item-line').forEach(line=>{const sel=line.querySelector('.il-product'),cur=sel.value;sel.innerHTML=opts;
  if([...sel.options].some(o=>o.value===cur))sel.value=cur;else if(cur)line.querySelector('.il-qty').value='';// product gone: never move its quantity to another one
  updateLineFields(line)});updateTotals()}
function updateLineFields(line){const p=leaves().find(p=>p.id===line.querySelector('.il-product').value),lumber=p?.category==='Coco lumber';
 line.classList.toggle('nolumber',!lumber);line.querySelectorAll('.dimensions').forEach(el=>el.classList.toggle('hidden',!lumber));
 line.querySelector('.il-qty-label').textContent=lumber?'Number of pieces':'Quantity ('+(p?.unit||'items')+')';
 line.querySelector('.line-bf').style.display=lumber?'block':'none'}
function updateTotals(){let total=0,any=false;document.querySelectorAll('.item-line').forEach(line=>{const lumber=!line.classList.contains('nolumber'),v=s=>Number(line.querySelector(s).value)||0;
  const bf=lumber?v('.il-thick')*v('.il-width')*v('.il-length')/12*v('.il-qty'):0;any=any||lumber;total+=bf;line.querySelector('.il-bf').textContent=lumber?fmt(bf):'—'});
 $('moveBfTotal').textContent=any?'Total coco lumber: '+fmt(total)+' board feet':''}
function updateMoveFields(){const out=txMode==='out',type=$('moveType').value;
 $('reasonWrap').style.display=out?'':'none';
 $('destinationWrap').style.display=out&&type==='Transferred'?'':'none';
 $('noteRequired').textContent=out&&type!=='Sold'?'(required)':'(optional)'}
function clearMove(){$('moveLines').innerHTML='';$('moveNote').value='';$('moveDestination').value='';$('moveType').value='Sold';updateMoveFields();updateTotals()}
$('moveType').addEventListener('change',updateMoveFields);
async function saveMovement(){const items=[...document.querySelectorAll('.item-line')].map(line=>{const v=s=>line.querySelector(s).value;
  return {productId:v('.il-product'),qty:v('.il-qty'),thick:v('.il-thick'),width:v('.il-width'),length:v('.il-length')}});
 const type=txMode==='in'?'Received':$('moveType').value;
 // the rules check every line together; all of them are saved as one step
 if(!await act('recordMovement',{type,items,note:$('moveNote').value,dest:$('moveDestination').value}))return;
 clearMove();addLine();
 toast(`Saved on this device: ${type} · ${items.length} item${items.length===1?'':'s'}. Stock updated.`)}

/* ---- history / report ---- */
function renderHistory(){const q=($('historySearch').value||'').toLowerCase(),type=$('historyType').value||'',date=$('historyDate').value||'';
 const list=[...movements].sort((a,b)=>b.date.localeCompare(a.date)).filter(m=>(!type||m.type===type)&&(!date||dkey(m.date)===date)&&`${m.product} ${m.type} ${m.note} ${m.user}`.toLowerCase().includes(q));
 $('historyRows').innerHTML=list.map(m=>`<tr><td>${new Date(m.date).toLocaleString('en-PH',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})}</td><td><span class="strong">${esc(m.product)}</span>${m.dimensions?`<div class="small-note">${esc(m.dimensions)}</div>`:''}</td><td>${typeBadge(m.type)}${syncBadge(m)}</td><td>${m.type==='Adjustment'?(m.dir==='IN'?'+':'−'):''}${fmt(m.qty)} ${esc(m.unit)}</td><td>${esc(m.note||'—')}</td><td>${esc(m.user)}</td></tr>`).join('')||'<tr><td colspan="6"><div class="empty">No matching movements.</div></td></tr>'}
function renderReport(){const date=$('reportDate').value||today();
 $('reportDateLabel').textContent=new Date(date+'T12:00:00').toLocaleDateString('en-PH',{month:'short',day:'numeric',year:'numeric'});
 const dayMoves=counted().filter(m=>dkey(m.date)===date);
 const total=ms=>ms.reduce((s,m)=>s+m.qty,0);
 const rows=products.filter(p=>(!p.removed||dayMoves.some(m=>m.productId===p.id))&&!products.some(c=>c.parent_id===p.id));// parents hold no stock: their sizes are listed// removed products still appear on days they moved
 $('reportRows').innerHTML=rows.map(p=>{const ms=dayMoves.filter(m=>m.productId===p.id);
  const inQty=total(ms.filter(isIn)),sold=total(ms.filter(m=>m.type==='Sold')),other=total(ms.filter(m=>!isIn(m)&&m.type!=='Sold'));
  // closing = stock now, undone for every movement dated after the selected day; opening = closing undone for that day
  const later=counted().filter(m=>m.productId===p.id&&dkey(m.date)>date).reduce((s,m)=>s+(isIn(m)?m.qty:-m.qty),0);
  const closing=p.stock-later,opening=closing-inQty+sold+other;
  return `<tr><td><span class="strong">${esc(label(p))}</span><div class="small-note">${esc(p.unit)}${p.removed?' · removed':''}</div></td><td>${fmt(opening)}</td><td>${fmt(inQty)}</td><td>${fmt(sold)}</td><td>${fmt(other)}</td><td><span class="strong">${fmt(closing)}</span></td></tr>`}).join('')||'<tr><td colspan="6"><div class="empty">No products yet.</div></td></tr>'}

/* ---- accounts (admin) ---- */
function renderUsers(){const ord=u=>u.role==='pending'?0:1,nm=u=>String(u.username||u.email||'');
 $('userRows').innerHTML=[...users].sort((a,b)=>ord(a)-ord(b)||nm(a).localeCompare(nm(b))).map(u=>`<tr><td><span class="strong">${esc(u.username||'—')}</span>${u.id===me.id?' <span class="badge">you</span>':''}</td><td>${esc(u.contact_email||u.email||'—')}</td><td><select ${u.id===me.id?'disabled':''} onchange="setRole('${u.id}',this.value)"><option value="pending" ${u.role==='pending'?'selected':''}>Pending (no access)</option><option value="cashier" ${u.role==='cashier'?'selected':''}>Cashier</option><option value="admin" ${u.role==='admin'?'selected':''}>Admin</option></select></td></tr>`).join('')||'<tr><td colspan="3"><div class="empty">No accounts to show.</div></td></tr>'}
async function loadUsers(){if(!isAdmin())return;users=[];renderUsers();$('userMsg').textContent='Loading…';
 try{if(!navigator.onLine||!await Cloud.hasSession(me.id))throw new Error('Managing accounts needs internet. Connect, sign out, and sign in again.');
  users=await Cloud.profiles();$('userMsg').textContent='';renderUsers()}catch(e){$('userMsg').textContent=e.message}}
async function setRole(id,role){if(!isAdmin())return;
 if(role==='admin'&&!confirm('Make this person an Admin? Admins can change data, upload it and change roles.'))return loadUsers();
 try{await Cloud.setRole(id,role);toast('Role updated. It applies on this device the next time they sign in with internet.')}catch(e){alert(e.message)}
 loadUsers()}

/* ---- settings / products ---- */
function renderUnitRows(){if(!isAdmin())return;const f=document.activeElement;if(f&&f.id&&f.id.startsWith('unit-'))return;// don't wipe a unit being typed
 const q=($('productSearch').value||'').toLowerCase(),out=[];
 const txt=p=>`${label(p)} ${p.category}`.toLowerCase(),btn='style="color:#a33;border-color:#e8c6c2"';
 const acts=(p,addSize)=>`<td style="white-space:nowrap">${addSize?`<button class="btn-light btn-sm" onclick="openProduct('${p.id}')">+ Add size</button> `:''}<button class="btn-light btn-sm" onclick="editProduct('${p.id}')">Edit</button> <button class="btn-light btn-sm" ${btn} onclick="removeProduct('${p.id}')">Delete</button></td>`;
 for(const p of active()){if(p.parent_id)continue;const ks=kidsOf(p),pm=txt(p).includes(q),shown=pm?ks:ks.filter(k=>txt(k).includes(q));
  if(!pm&&!shown.length)continue;
  const tot=ks.length?ks.reduce((a,k)=>a+k.stock,0):p.stock;
  out.push(`<tr${ks.length?' style="background:#faf6ef"':''}><td><span class="strong">${esc(p.name)}</span>${ks.length?` <span class="badge">${ks.length} size${ks.length===1?'':'s'}</span>`:''}</td><td>${esc(p.category)}</td><td>${fmt(tot)}</td><td><input id="unit-${p.id}" value="${esc(p.unit)}" style="width:110px;border:1px solid var(--line);border-radius:8px;padding:7px"> <button class="btn-outline btn-sm" onclick="changeUnit('${p.id}')">Save unit</button></td>${acts(p,p.category!=='Coco lumber')}</tr>`);
  shown.forEach(k=>out.push(`<tr><td><span style="padding-left:22px">↳ ${esc(k.name)}</span></td><td>${esc(k.category)}</td><td>${fmt(k.stock)}</td><td>${esc(k.unit)} <span class="small-note">(follows parent)</span></td>${acts(k,false)}</tr>`))}
 $('unitRows').innerHTML=out.join('')||'<tr><td colspan="5"><div class="empty">No products match.</div></td></tr>'}
async function changeUnit(id){if(await act('changeUnit',{id,unit:$('unit-'+id).value}))toast('Unit updated. Past history keeps the unit it was recorded in.')}
function syncUnit(){const u=$('productUnit');if(chosenCategory()==='Coco lumber')u.value='board feet';else if(u.value.trim().toLowerCase()==='board feet')u.value='items'}
function modalMode(m){// m: 'normal' | 'size' (category and unit follow the parent) | 'parent' (stock is held by its sizes)
 $('productCategory').closest('.field').style.display=m==='size'?'none':'';$('productUnit').closest('.field').style.display=m==='size'?'none':'';
 $('productStock').closest('.field').style.display=m==='parent'?'none':'';
 $('productName').previousElementSibling.textContent=m==='size'?'Size name':'Product name';$('productName').placeholder=m==='size'?'e.g. 4mm':'e.g. Plywood sheet'}
function openProduct(parentId){if(!isAdmin())return;fillCategorySelect();$('productParentId').value='';$('productCategoryNew').value='';$('productCategoryNew').style.display='none';$('productModalTitle').textContent='Add product';$('productForm').reset();$('editProductId').value='';$('productStock').value='0.00';syncUnit();modalMode('normal');
 if(parentId){const par=active().find(x=>x.id===parentId);if(!par)return;
  if(par.stock>0&&!hasKids(par))return alert(`${par.name} still has ${fmt(par.stock)} ${par.unit} in stock. Edit it and set its stock to 0 first, then enter that stock as the opening stock of a size.`);
  $('productParentId').value=parentId;$('productModalTitle').textContent='Add size to '+par.name;modalMode('size')}
 $('productModal').classList.add('show')}
function editProduct(id){if(!isAdmin())return;const p=active().find(p=>p.id===id);if(!p)return;$('productParentId').value='';modalMode(p.parent_id?'size':hasKids(p)?'parent':'normal');$('productModalTitle').textContent=p.parent_id?'Edit size of '+parentOf(p).name:'Edit product';$('editProductId').value=p.id;$('productName').value=p.name;fillCategorySelect();$('productCategory').value=p.category;$('productCategoryNew').value='';$('productCategoryNew').style.display='none';$('productUnit').value=p.unit;$('productStock').value=p.stock;$('productReorder').value=p.reorder;$('productModal').classList.add('show')}
$('productCategoryNew').addEventListener('input',syncUnit);
$('productForm').addEventListener('submit',async e=>{e.preventDefault();
 const id=$('editProductId').value||null,parentId=$('productParentId').value||null;
 const isSize=!!parentId||!!(products.find(x=>x.id===id)||{}).parent_id,category=isSize?'':chosenCategory();
 if(!isSize&&!category)return alert('Type a name for the new category, or pick an existing one.');
 if(category==='Coco lumber')$('productUnit').value='board feet';
 if(await act('saveProduct',{id,parentId,category,name:$('productName').value,unit:$('productUnit').value,stock:$('productStock').value,reorder:$('productReorder').value}))closeModal('productModal')});
async function removeProduct(id){if(!isAdmin())return;const p=active().find(p=>p.id===id);if(!p)return;
 const ks=kidsOf(p),stock=ks.length?ks.reduce((a,k)=>a+k.stock,0):p.stock;
 if(!confirm(`Delete ${label(p)}${ks.length?` and its ${ks.length} size${ks.length===1?'':'s'}`:''}? It will be hidden from inventory.`+(stock>0?` Remaining stock (${fmt(stock)} ${p.unit}) will be written off in the history.`:'')+' Past movement history is kept.'))return;
 if(await act('removeProduct',{id}))toast('Product deleted. History preserved.')}
async function exportCsv(){const cell=x=>{x=String(x??'');if(/^[=+\-@\t\r]/.test(x))x="'"+x;return '"'+x.replace(/"/g,'""')+'"'};// leading ' stops Excel running notes as formulas
 const status=m=>m.cancelled?'Cancelled':m.up?'Uploaded':'Waiting to upload';
 const rows=[['Date','Product','Movement type','Quantity','Unit','Note','Recorded by','Status'],...[...movements].sort((a,b)=>a.date.localeCompare(b.date)).map(m=>[m.date,m.product,m.type,m.qty.toFixed(2),m.unit,m.note,m.user,status(m)])];
 try{toast('Saved to '+await Device.saveFile(`cocolumber-movement-history-${today()}.csv`,'﻿'+rows.map(r=>r.map(cell).join(',')).join('\r\n'),'text/csv;charset=utf-8'))}catch(e){alert('Could not save the file: '+e.message)}}

/* ---- waiting list and Approve & upload ---- */
// sales recorded by version 10 are still listed, without their peso amount
const summaryOf=e=>e.kind==='sale'?e.summary.replace(/^Sale ₱[\d.]+: /,'Sold: '):e.summary;
function renderUploads(){const mine=state.entries.filter(e=>isAdmin()||e.userEmail===me.email),n=waiting().length;
 $('waitCount').textContent=n;$('waitCount').style.display=n?'':'none';
 $('topWaiting').textContent=n?`${n} waiting to upload`:'All uploaded';$('topWaiting').classList.toggle('has',n>0);
 $('lastUpload').textContent=meta.lastUpload?'Last upload from this device: '+when(meta.lastUpload):'Nothing has been uploaded from this device yet.';
 const rank=e=>e.status==='waiting'?0:1,list=[...mine].sort((a,b)=>rank(a)-rank(b)||b.at.localeCompare(a.at)).slice(0,Math.max(100,n));
 const badge=e=>e.status==='waiting'?'<span class="badge gold">Waiting</span>':e.status==='cancelled'?`<span class="badge red">Cancelled</span><div class="small-note">by ${esc(e.cancelledBy)}</div>`:'<span class="badge">Uploaded</span>';
 $('uploadRows').innerHTML=list.map(e=>`<tr><td>${when(e.at)}</td><td>${esc(e.user)}</td><td class="wrap">${esc(summaryOf(e))}</td><td>${badge(e)}</td><td>${isAdmin()&&e.status==='waiting'&&['sale','movement'].includes(e.kind)?`<button class="btn-light btn-sm danger" onclick="cancelEntry('${e.id}')">Cancel</button>`:''}</td></tr>`).join('')||'<tr><td colspan="5"><div class="empty">Nothing recorded on this device yet.</div></td></tr>'}
async function cancelEntry(id){const e=state.entries.find(x=>x.id===id);if(!e)return;
 if(!confirm(`Cancel this entry?\n\n${summaryOf(e)}\n\nThe stock change is undone, and the entry stays in the list marked Cancelled.`))return;
 if(await act('cancelEntry',{id}))toast('Entry cancelled. Stock change undone.')}
async function approveUpload(){if(!isAdmin()||busy)return;
 const n=waiting().length;
 if(!n&&!(meta.unacked||[]).length)return alert('Nothing is waiting to be uploaded.');
 if(!navigator.onLine)return alert('No internet. Your records are safe on this device. Try again when you are online.');
 try{if(!await Cloud.hasSession(me.id)){
   const a=await ask('Confirm it is you','Enter your password to upload.',[{label:'Password',type:'password'}]);if(!a)return;
   const acc=await Cloud.signIn(me.email,a[0]);if(!acc.online||acc.id!==me.id)throw new Error('Could not sign in to the cloud. Check the internet and try again.')}
  if(!confirm(`Approve and upload ${n} change${n===1?'':'s'} to the cloud?`))return;
  if(busy)return;busy=true;working('Uploading… keep the app open.');
  try{const batch=Core.buildBatch(state),batchId=crypto.randomUUID(),unacked=meta.unacked||[];
   await setMeta({unacked:[...unacked,batchId]});// remembered first: if the answer gets lost, the next try is recognised
   const base=await Cloud.upload(batch,{batchId,base:meta.base,unacked});
   const at=new Date().toISOString(),changes=Core.markUploaded(state,batch.ids,at),m={base,unacked:[],lastUpload:at};
   await Store.save(changes,m);state=Core.apply(state,changes);Object.assign(meta,m);show();autoBackup();
   alert('Uploaded. The cloud now has everything from this device.')}
  finally{busy=false;working('')}}
 catch(e){alert('Not uploaded: '+e.message+'\n\nYour records are still saved on this device.')}}

/* ---- backup, restore, erase ---- */
let backupTimer=null;
const backupText=()=>Core.makeBackup(state,meta,new Date().toISOString());
const stamp=()=>`${today()}-${new Date().toTimeString().slice(0,8).replace(/:/g,'')}`;
function scheduleBackup(){clearTimeout(backupTimer);backupTimer=setTimeout(autoBackup,3000)}
// one file per day on this device, rewritten as the day goes on; older days are never deleted
async function autoBackup(){clearTimeout(backupTimer);if(!meta.initialized||!Device.native)return;
 try{const path=await Device.saveFile(`backup-${today()}-${meta.deviceId.slice(0,4)}.json`,backupText());await setMeta({lastBackup:{at:new Date().toISOString(),path},backupError:null})}
 catch(e){await setMeta({backupError:e.message||String(e)});toast('Backup file could not be saved. See Product & units settings.')}
 renderDeviceData()}
async function saveBackupNow(){if(!isAdmin())return;
 try{const path=await Device.saveFile(`backup-${stamp()}.json`,backupText());await setMeta({lastBackup:{at:new Date().toISOString(),path},backupError:null});renderDeviceData();toast('Backup saved to '+path)}catch(e){alert('Could not save the backup: '+e.message)}}
function renderDeviceData(){$('backupInfo').textContent=meta.backupError?'Backup problem: '+meta.backupError:meta.lastBackup?`Last backup file: ${meta.lastBackup.path} (${when(meta.lastBackup.at)})`:Device.native?'A backup file is saved automatically after changes.':'Automatic backup files are saved by the Android app.';
 $('appVersion').textContent='App version '+APP_VERSION}
async function myPasswordOk(password){const a=(await Store.accounts()).find(x=>x.id===me.id);return !!a&&await Device.hashPassword(password,a.salt)===a.hash}
async function restoreBackup(input){const file=input.files[0];input.value='';if(!file||!isAdmin())return;
 try{const b=Core.readBackup(await file.text()),n=b.state.entries.filter(e=>e.status==='waiting').length;
  const a=await ask('Restore from backup',`This replaces the data on this device with the backup from ${when(b.at)}: ${b.state.products.length} products, ${b.state.movements.length} history lines, ${n} waiting to upload. You now have ${waiting().length} waiting; a safety copy of today's data is saved first.`,[{label:'Your password',type:'password'}]);
  if(!a)return;if(!await myPasswordOk(a[0]))return alert('Wrong password. Nothing was changed.');
  await Device.saveFile(`before-restore-${stamp()}.json`,backupText());
  const m={initialized:true,base:b.meta.base,unacked:b.meta.unacked||[],lastUpload:null};
  await Store.replaceAll(b.state,m);Object.assign(meta,m);state=b.state;show();clearMove();addLine();toast('Backup restored.')}
 catch(e){alert('Not restored: '+e.message)}}
async function eraseDevice(){if(!isAdmin())return;const n=waiting().length;
 const a=await ask('Erase data on this device',(n?`WARNING: ${n} change${n===1?' has':'s have'} NOT been uploaded and will be removed from this device. `:'')+'Products, stock and history are removed from this device only. The cloud copy is not touched. A safety backup file is saved first.',
  [{label:'Your password',type:'password'},{label:'Type ERASE to confirm',type:'text'}]);
 if(!a)return;
 if(!await myPasswordOk(a[0]))return alert('Wrong password. Nothing was erased.');
 if(a[1].trim()!=='ERASE')return alert('You did not type ERASE. Nothing was erased.');
 try{const path=await Device.saveFile(`before-erase-${stamp()}.json`,backupText());// no safety copy, no erase
  const m={initialized:false,base:0,unacked:[],lastUpload:null,lastBackup:null};
  clearTimeout(backupTimer);await Store.wipe(m);Object.assign(meta,m);state=Core.emptyState();show();await signOut();
  loginMsg('Data erased from this device. Safety copy: '+path,true)}
 catch(e){alert('Nothing was erased: '+e.message)}}

/* ---- small question box ---- */
let askResolve=null;
function ask(title,text,fields){return new Promise(resolve=>{askDone(null);askResolve=resolve;$('askTitle').textContent=title;$('askText').textContent=text;
 $('askFields').innerHTML=fields.map((f,i)=>`<div class="field"><label for="ask${i}">${esc(f.label)}</label><input id="ask${i}" type="${f.type}" autocomplete="off" autocapitalize="none" required></div>`).join('');
 $('askModal').classList.add('show');$('ask0').focus()})}
function askDone(values){$('askModal').classList.remove('show');$('askFields').innerHTML='';const r=askResolve;askResolve=null;if(r)r(values)}
$('askForm').addEventListener('submit',e=>{e.preventDefault();askDone([...$('askFields').querySelectorAll('input')].map(i=>i.value))});

/* ---- updates inside the app ---- */
const newer=(a,b)=>{const x=String(a).split('.').map(Number),y=String(b).split('.').map(Number);for(let i=0;i<3;i++)if((x[i]||0)!==(y[i]||0))return (x[i]||0)>(y[i]||0);return false};
async function checkUpdate(){if(!Device.native||!navigator.onLine)return;
 try{const r=await fetch(UPDATE_URL+'/update/latest.json',{cache:'no-store'});if(!r.ok)return;const u=await r.json();
  if(u.version&&u.url&&u.checksum&&newer(u.version,APP_VERSION)){newUpdate=u;$('updateText').textContent=`Update available: version ${u.version}`;$('updateBar').style.display=''}}catch(e){}}
async function installUpdate(){if(!newUpdate||busy)return;
 if(!confirm(`Install version ${newUpdate.version} now? Your data stays on this device. The app will restart.`))return;
 busy=true;working('Downloading the update…');
 try{await autoBackup();const bundle=await Device.Updater.download({url:newUpdate.url,version:newUpdate.version,checksum:newUpdate.checksum});await Device.Updater.set(bundle)}
 catch(e){alert('The update was not installed: '+e.message)}finally{busy=false;working('')}}

/* ---- start ---- */
$('historyDate').value='';
document.addEventListener('visibilitychange',()=>{if(document.hidden){if(backupTimer)autoBackup()}else{checkUpdate();refreshRole();if(me)renderAll()}});
window.addEventListener('online',()=>{checkUpdate();refreshRole()});
if(Device.native)Device.App.addListener('backButton',()=>{
 if($('working').classList.contains('show'))return;
 if($('askModal').classList.contains('show'))return askDone(null);
 if($('productModal').classList.contains('show'))return closeModal('productModal');
 if($('sidebar').classList.contains('mobile-open'))return toggleSidebar();
 if(me&&!$('page-stock').classList.contains('active'))return navigate('stock');
 Device.App.minimizeApp()});
(async()=>{
 try{await Store.open();meta=await Store.meta();state=await Store.load();if(!meta.deviceId)await setMeta({deviceId:crypto.randomUUID()})}
 catch(e){broken='Could not open the data on this device ('+e.message+'). Close the app and open it again. Do not clear the app data.';showLogin();return loginMsg(broken)}
 navigator.storage?.persist?.();
 const account=meta.initialized&&(await Store.accounts()).find(a=>a.id===meta.currentUser);
 if(account)await enterApp(account);else showLogin();
 if(Device.native)Device.Updater.notifyAppReady();// tells the updater this version works; otherwise it goes back to the last one
 checkUpdate();refreshRole()})();
