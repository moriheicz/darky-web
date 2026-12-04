// Kontrola API proti běžícímu `npm run dev` s ADMIN_PASSWORD=spravce-test-123 a prázdnou databází: node test/api.test.mjs
const B='http://localhost:8787';
const jar={};
async function call(who,method,path,json,extra={}){
  const h={...(extra.headers||{})}; if(json!==undefined){h['content-type']='application/json';}
  if(jar[who]) h.cookie=jar[who];
  const r=await fetch(B+path,{method,headers:h,body:json!==undefined?JSON.stringify(json):extra.body});
  const sc=r.headers.get('set-cookie'); if(sc) jar[who]=sc.split(';')[0];
  let d; const t=await r.text(); try{d=JSON.parse(t)}catch{d=t.slice(0,60)}
  return {s:r.status,d};
}
const ok=(c,m)=>{console.log((c?'OK  ':'FAIL')+' '+m); if(!c) process.exitCode=1;};
let r;
// hlavní správce a profily
r=await call('a','POST','/api/admin/login',{username:'admin',password:'spatne'}); ok(r.s===401,'admin bad pw');
r=await call('a','POST','/api/admin/login',{username:'admin',password:'spravce-test-123'}); ok(r.s===200,'admin login');
r=await call('a','POST','/api/admin/profiles',{name:'Petr',username:'petr',password:'kratke'}); ok(r.s===400,'short first pw rejected');
r=await call('a','POST','/api/admin/profiles',{name:'Petr',username:'Petr',password:'prvni-heslo'}); const petr=r.d.id; ok(r.s===200,'profile petr');
r=await call('a','POST','/api/admin/profiles',{name:'Jana',username:'jana',password:'prvni-heslo2'}); const jana=r.d.id; ok(r.s===200,'profile jana');
r=await call('a','POST','/api/admin/profiles',{name:'X',username:'PETR',password:'prvni-heslo3'}); ok(r.s===400,'duplicate username');
r=await call('a','GET','/api/admin/gifts'); ok(r.s===404,'admin has no gift api');
// petr: první přihlášení
r=await call('p','POST','/api/admin/login',{username:'petr',password:'prvni-heslo'}); ok(r.s===200,'petr login');
r=await call('p','GET','/api/admin/data'); ok(r.s===403&&r.d.mustChange,'petr must change pw');
r=await call('p','POST','/api/admin/password',{current:'spatne',password:'petrovo-heslo'}); ok(r.s===400,'wrong current pw');
r=await call('p','POST','/api/admin/password',{current:'prvni-heslo',password:'petrovo-heslo'}); ok(r.s===200,'petr changed pw');
r=await call('p','GET','/api/admin/data'); ok(r.s===200&&r.d.roles.length===3,'petr default roles');
const [spouse,fam,fr]=r.d.roles.map(x=>x.id); const PS=r.d.slug; ok(/^[A-Za-z0-9_-]{16}$/.test(PS),'petr has random link');
r=await call('p','POST','/api/admin/access',{label:'Manželka',password:'heslo1-x',roleId:spouse}); ok(r.s===200,'access wife');
r=await call('p','POST','/api/admin/access',{label:'Rodina',password:'heslo2-x',roleId:fam}); ok(r.s===200,'access fam');
r=await call('p','POST','/api/admin/access',{label:'Přátelé',password:'heslo3-x',roleId:fr}); ok(r.s===200,'access fr');
r=await call('p','POST','/api/admin/access',{label:'dup',password:'heslo3-x',roleId:fr}); ok(r.s===400,'dup pw within profile rejected');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64');
r=await call('p','POST','/api/admin/images',undefined,{headers:{'content-type':'image/png'},body:png}); const img=r.d.id; ok(r.s===200&&img,'image upload');
r=await call('p','POST','/api/admin/gifts',{title:'Jen pro manželku',roles:[spouse],imageId:img,price:'1 200',link:'https://example.com/x',discountCode:'SLEVA10'}); const gWife=r.d.id; ok(r.s===200,'gift wife-only');
r=await call('p','POST','/api/admin/gifts',{title:'Pro všechny',roles:[spouse,fam,fr]}); const gAll=r.d.id; ok(r.s===200,'gift all');
r=await call('p','POST','/api/admin/gifts',{title:'Kolo',roles:[spouse,fam],isGroup:true,price:10000}); const gGrp=r.d.id; ok(r.s===200,'gift group');
r=await call('p','POST','/api/admin/gifts',{title:'x',link:'javascript:alert(1)',roles:[]}); ok(r.s===400,'bad link rejected');
// jana
r=await call('j','POST','/api/admin/login',{username:'jana',password:'prvni-heslo2'}); r=await call('j','POST','/api/admin/password',{current:'prvni-heslo2',password:'janino-heslo'}); ok(r.s===200,'jana changed pw');
r=await call('j','GET','/api/admin/data'); const jRoles=r.d.roles.map(x=>x.id); const JS=r.d.slug; ok(JS!==PS,'jana own link'); ok(r.d.gifts.length===0&&r.d.access.length===0,'jana sees nothing of petr');
r=await call('j','POST','/api/admin/gifts',{title:'Janin dárek',roles:[jRoles[1],spouse]}); const gJana=r.d.id;
r=await call('j','GET','/api/admin/data'); ok(JSON.stringify(r.d.gifts[0].roles)===JSON.stringify([jRoles[1]]),'foreign role ignored on gift');
r=await call('j','POST','/api/admin/access',{label:'Rodina',password:'jana-rodina',roleId:jRoles[1]}); ok(r.s===200,'jana guest pw');
r=await call('j','POST','/api/admin/access',{label:'Přátelé',password:'heslo3-x',roleId:jRoles[2]}); ok(r.s===200,'same pw as petr allowed in other profile (no leak)');
r=await call('z','GET','/api/who?p='+JS); ok(r.d.name==='Jana','who by link');
r=await call('z','GET','/api/who?p=neexistuje123456'); ok(r.s===404,'unknown link');
r=await call('j','GET','/img/'+img); ok(r.s===404,'jana cannot see petr image');
r=await call('j','DELETE','/api/admin/gifts/'+gWife); ok(r.s===404,'jana cannot delete petr gift');
// hosté
r=await call('f','GET','/api/lists'); ok(r.s===401,'guest needs login');
r=await call('f','POST','/api/login',{password:'heslo2-x'}); ok(r.s===401,'pw without link rejected');
r=await call('f','POST','/api/login',{password:'heslo2-x',profile:JS}); ok(r.s===401,'petr pw on jana link rejected');
r=await call('f','POST','/api/login',{password:'heslo2-x',profile:PS}); ok(r.s===200,'family login');
const T1='tokenfamily1234567890abcd', T2='tokenfriend1234567890abcd', T3='tokenwife12345678901234567';
r=await call('f','GET','/api/lists',undefined,{headers:{'x-token':T1}});
let titles=r.d.lists.flatMap(l=>l.gifts.map(g=>g.title));
ok(!titles.includes('Jen pro manželku')&&!titles.includes('Janin dárek'),'family (petr pw) sees no wife-only, no jana: '+titles);
r=await call('f','GET','/img/'+img); ok(r.s===404,'family cannot fetch wife-only image');
r=await call('f','POST',`/api/gifts/${gWife}/reserve`,{token:T1}); ok(r.s===404,'family cannot reserve wife-only');
r=await call('f','POST',`/api/gifts/${gAll}/reserve`,{token:T1}); ok(r.s===200,'family reserves');
r=await call('f','POST','/api/login',{password:'jana-rodina',profile:JS}); ok(r.s===200,'family adds jana pw');
r=await call('f','GET','/api/lists',undefined,{headers:{'x-token':T1}});
ok(JSON.stringify(r.d.lists.map(l=>[l.person.name,l.gifts.map(g=>g.title)]))===JSON.stringify([['Petr',['Pro všechny','Kolo']],['Jana',['Janin dárek']]]),'both lists '+JSON.stringify(r.d.access));
r=await call('p2','POST','/api/login',{password:'heslo3-x',profile:PS}); ok(r.s===200,'friend login');
r=await call('p2','GET','/api/lists',undefined,{headers:{'x-token':T2}});
ok(JSON.stringify(r.d.lists.map(l=>l.gifts.map(g=>[g.title,g.status])))==JSON.stringify([[['Pro všechny',{reserved:true,mine:false}]]]),'friend sees only all, reserved');
r=await call('p2','POST',`/api/gifts/${gAll}/reserve`,{token:T2}); ok(r.s===409,'double reserve blocked');
r=await call('p2','POST',`/api/gifts/${gAll}/unreserve`,{token:T2}); ok(r.s===200,'anyone who sees gift can cancel');
r=await call('p2','POST',`/api/gifts/${gJana}/unreserve`,{token:T2}); ok(r.s===404,'cannot touch invisible gift');
r=await call('f','POST',`/api/gifts/${gAll}/reserve`,{token:T1}); ok(r.s===200,'family re-reserves');
r=await call('w','POST','/api/login',{password:'heslo1-x',profile:PS}); ok(r.s===200,'wife login');
r=await call('w','GET','/api/lists',undefined,{headers:{'x-token':T3}});
titles=r.d.lists.flatMap(l=>l.gifts.map(g=>g.title)); ok(titles.includes('Jen pro manželku'),'wife sees wife-only');
r=await call('w','GET','/img/'+img); ok(r.status===200||r.s===200,'wife gets image');
// sbírka
r=await call('f','POST',`/api/gifts/${gGrp}/join`,{token:T1,name:'Babička',contact:'777 123 456',amount:'4000'}); ok(r.s===200,'join group');
r=await call('w','POST',`/api/gifts/${gGrp}/join`,{token:T3,name:'Jana',contact:'',amount:6000}); ok(r.s===200,'join without contact');
r=await call('w','POST',`/api/gifts/${gGrp}/join`,{token:T3,name:'Jana',amount:1}); ok(r.s===409,'no double join');
r=await call('w','POST',`/api/gifts/${gGrp}/join`,{token:'nonametoken1234567890abc',name:''}); ok(r.s===400,'name required');
r=await call('w','GET','/api/lists',undefined,{headers:{'x-token':T3}});
const grp=r.d.lists[0].gifts.find(g=>g.id===gGrp); ok(grp.status.full&&grp.status.organizer.name==='Babička'&&grp.status.members.length===2,'group status');
r=await call('f','GET','/api/lists',undefined,{headers:{'x-token':'someothertoken123456789'}});
const g2=r.d.lists.flatMap(l=>l.gifts).find(g=>g.id===gGrp); ok(!g2.status.organizer&&!JSON.stringify(g2).includes('777'),'non-member sees names, not contact');
r=await call('f','POST',`/api/gifts/${gGrp}/remove`,{token:'someothertoken123456789',claimId:g2.status.members[1].id}); ok(r.s===200,'remove contribution');
// správa nevidí rezervace, ale varuje
r=await call('p','GET','/api/admin/data'); ok(!JSON.stringify(r.d).includes('Babička'),'profile data hides reservations');
r=await call('p','DELETE',`/api/admin/gifts/${gAll}`); ok(r.s===409&&r.d.reserved,'delete reserved warns');
r=await call('p','DELETE',`/api/admin/gifts/${gAll}?force=1`); ok(r.s===200,'force delete');
// změny hesel odhlašují
r=await call('p','GET','/api/admin/data'); const famAcc=r.d.access.find(a=>a.label==='Rodina');
r=await call('p','PUT','/api/admin/access/'+famAcc.id,{...famAcc,password:'nove-heslo2'}); ok(r.s===200,'change fam pw');
r=await call('f','GET','/api/lists'); ok(r.s===200&&r.d.lists.map(l=>l.person.name).join()==='Jana','old petr key dropped, jana key stays');
r=await call('a','PUT','/api/admin/profiles/'+jana,{name:'Jana',username:'jana',password:'docasne-999'}); ok(r.s===200,'admin resets jana');
r=await call('j','GET','/api/admin/data'); ok(r.s===401,'jana session revoked');
r=await call('j','POST','/api/admin/login',{username:'jana',password:'docasne-999'}); r=await call('j','GET','/api/admin/data'); ok(r.s===403,'jana must change again');
// bezpečnost
r=await call('w','POST',`/api/gifts/${gWife}/reserve`,{token:T3},{headers:{origin:'https://evil.example'}}); ok(r.s===403,'cross-origin blocked');
r=await call('a','DELETE','/api/admin/profiles/'+jana); ok(r.s===200,'delete jana profile');
r=await call('f','GET','/api/lists'); ok(r.s===401,'jana guest key gone');
for(let i=0;i<10;i++) await call('x','POST','/api/login',{password:'nope'+i});
r=await call('x','POST','/api/login',{password:'heslo3-x',profile:PS}); ok(r.s===429,'rate limited');
r=await fetch(B+'/'); ok(r.status===200,'index served'); r=await fetch(B+'/p/'+PS); ok(r.status===200&&(await r.text()).includes('Seznam přání'),'profile link serves page');
r=await call('p','POST','/api/admin/link',{}); ok(r.s===200&&r.d.slug!==PS,'new link');
r=await call('z','GET','/api/who?p='+PS); ok(r.s===404,'old link dead'); r=await fetch(B+'/admin'); ok(r.status===200 && (await r.text()).includes('Správa dárků'),'admin served');
