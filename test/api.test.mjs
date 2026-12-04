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
r=await call('a','POST','/api/admin/login',{password:'spatne'}); ok(r.s===401,'admin bad pw');
r=await call('a','POST','/api/admin/login',{password:'spravce-test-123'}); ok(r.s===200,'admin login');
r=await call('a','GET','/api/admin/data'); ok(r.s===200&&r.d.roles.length===3,'data roles '+JSON.stringify(r.d.roles));
const [spouse,fam,fr]=r.d.roles.map(x=>x.id);
r=await call('a','POST','/api/admin/people',{name:'Petr',managerPassword:''}); const petr=r.d.id; ok(r.s===200,'person petr');
r=await call('a','POST','/api/admin/people',{name:'Jana',managerPassword:'jana-sprava'}); const jana=r.d.id; ok(r.s===200,'person jana');
r=await call('a','POST','/api/admin/access',{label:'Manželka',password:'heslo1',roleId:spouse,personId:jana}); ok(r.s===200,'access wife '+JSON.stringify(r.d));
r=await call('a','POST','/api/admin/access',{label:'Rodina',password:'heslo2',roleId:fam,personId:''}); ok(r.s===200,'access fam');
r=await call('a','POST','/api/admin/access',{label:'Přátelé',password:'heslo3',roleId:fr}); ok(r.s===200,'access fr');
r=await call('a','POST','/api/admin/access',{label:'dup',password:'heslo3',roleId:fr}); ok(r.s===400,'dup pw rejected');
// image
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64');
r=await call('a','POST','/api/admin/images',undefined,{headers:{'content-type':'image/png'},body:png}); const img=r.d.id; ok(r.s===200&&img,'image upload');
r=await call('a','POST','/api/admin/gifts',{personId:petr,title:'Jen pro manželku',roles:[spouse],imageId:img,price:'1 200',link:'https://example.com/x',discountCode:'SLEVA10'}); const gWife=r.d.id; ok(r.s===200,'gift wife-only');
r=await call('a','POST','/api/admin/gifts',{personId:petr,title:'Pro všechny',roles:[spouse,fam,fr]}); const gAll=r.d.id; ok(r.s===200,'gift all');
r=await call('a','POST','/api/admin/gifts',{personId:petr,title:'Kolo',roles:[spouse,fam],isGroup:true,price:10000}); const gGrp=r.d.id; ok(r.s===200,'gift group');
r=await call('a','POST','/api/admin/gifts',{personId:jana,title:'Janin dárek',roles:[spouse,fam]}); const gJana=r.d.id; ok(r.s===200,'jana gift');
r=await call('a','POST','/api/admin/gifts',{personId:petr,title:'x',link:'javascript:alert(1)',roles:[]}); ok(r.s===400,'bad link rejected');
// guests
r=await call('f','GET','/api/lists'); ok(r.s===401,'guest needs login');
r=await call('f','POST','/api/login',{password:'heslo2'}); ok(r.s===200,'family login');
const T1='tokenfamily1234567890abcd', T2='tokenfriend1234567890abcd', T3='tokenwife12345678901234567';
r=await call('f','GET','/api/lists',undefined,{headers:{'x-token':T1}});
const famTitles=r.d.lists.flatMap(l=>l.gifts.map(g=>g.title));
ok(!famTitles.includes('Jen pro manželku'),'family does NOT see wife-only: '+famTitles.join(', '));
ok(famTitles.includes('Janin dárek'),'family sees Jana list');
r=await call('f','GET','/img/'+img); ok(r.s===404,'family cannot fetch wife-only image');
r=await call('f','POST',`/api/gifts/${gWife}/reserve`,{token:T1}); ok(r.s===404,'family cannot reserve wife-only');
r=await call('f','POST',`/api/gifts/${gAll}/reserve`,{token:T1}); ok(r.s===200,'family reserves');
r=await call('p','POST','/api/login',{password:'heslo3'}); ok(r.s===200,'friend login');
r=await call('p','GET','/api/lists',undefined,{headers:{'x-token':T2}}); 
ok(JSON.stringify(r.d.lists.map(l=>l.gifts.map(g=>[g.title,g.status])))==JSON.stringify([[['Pro všechny',{reserved:true,mine:false}]]]),'friend sees only all, reserved: '+JSON.stringify(r.d));
r=await call('p','POST',`/api/gifts/${gAll}/reserve`,{token:T2}); ok(r.s===409,'double reserve blocked');
r=await call('p','POST',`/api/gifts/${gAll}/unreserve`,{token:T2}); ok(r.s===200,'anyone who sees gift can cancel');
r=await call('p','POST',`/api/gifts/${gAll}/unreserve`,{token:T2}); ok(r.s===404,'cancel of free gift -> 404');
r=await call('f','POST',`/api/gifts/${gAll}/reserve`,{token:T1}); ok(r.s===200,'family re-reserves');
r=await call('p','POST',`/api/gifts/${gWife}/unreserve`,{token:T2}); ok(r.s===404,'cannot cancel invisible gift');
r=await call('w','POST','/api/login',{password:'heslo1'}); ok(r.s===200,'wife login');
r=await call('w','GET','/api/lists',undefined,{headers:{'x-token':T3}});
const wt=r.d.lists.flatMap(l=>l.gifts.map(g=>g.title)); ok(wt.includes('Jen pro manželku')&&!wt.includes('Janin dárek'),'wife sees wife-only, not own list: '+wt);
r=await call('w','GET','/img/'+img); ok(r.s===200,'wife gets image');
// group
r=await call('f','POST',`/api/gifts/${gGrp}/join`,{token:T1,name:'Babička',contact:'777 123 456',amount:'4000'}); ok(r.s===200,'join group');
r=await call('w','POST',`/api/gifts/${gGrp}/join`,{token:T3,name:'Jana',contact:'jana@x.cz',amount:6000}); ok(r.s===200,'wife join');
r=await call('w','POST',`/api/gifts/${gGrp}/join`,{token:T3,name:'Jana',contact:'x',amount:1}); ok(r.s===409,'no double join');
r=await call('f','POST',`/api/gifts/${gGrp}/join`,{token:'nocontacttoken1234567890',name:'Strejda',amount:''}); ok(r.s===200,'join without contact');
r=await call('f','POST',`/api/gifts/${gGrp}/join`,{token:'nonametoken1234567890abc',name:'',contact:'x'}); ok(r.s===400,'name still required');
r=await call('w','GET','/api/lists',undefined,{headers:{'x-token':T3}});
const grp=r.d.lists[0].gifts.find(g=>g.id===gGrp); ok(grp.status.full&&grp.status.organizer.name==='Babička'&&grp.status.members.length===3,'group status '+JSON.stringify(grp.status));
r=await call('f','GET','/api/lists',undefined,{headers:{'x-token':'someothertoken123456789'}});
const g2=r.d.lists.flatMap(l=>l.gifts).find(g=>g.id===gGrp); ok(g2.status.members.length===3&&!g2.status.organizer&&!JSON.stringify(g2).includes('777'),'non-member sees names, not contact');
r=await call('f','POST',`/api/gifts/${gGrp}/remove`,{token:'someothertoken123456789',claimId:g2.status.members[1].id}); ok(r.s===200,'remove contribution from other device');
r=await call('f','POST',`/api/gifts/${gGrp}/remove`,{token:'someothertoken123456789',claimId:g2.status.members[1].id}); ok(r.s===404,'remove twice -> 404');
r=await call('p','POST',`/api/gifts/${gGrp}/join`,{token:T2,name:'a',contact:'b'}); ok(r.s===404,'friend cannot see group gift');
// admin delete warnings
r=await call('a','GET','/api/admin/data'); ok(!JSON.stringify(r.d).includes('claims')&&!JSON.stringify(r.d).includes('Babička'),'admin data hides reservations');
r=await call('a','DELETE',`/api/admin/gifts/${gAll}`); ok(r.s===409&&r.d.reserved,'delete reserved warns');
r=await call('a','DELETE',`/api/admin/gifts/${gAll}?force=1`); ok(r.s===200,'force delete');
// manager
r=await call('m','POST','/api/admin/login',{password:'jana-sprava'}); ok(r.s===200,'jana manager login');
r=await call('m','GET','/api/admin/data'); ok(r.d.gifts.length===1&&r.d.access.length===0&&r.d.people.length===1,'manager scoped');
r=await call('m','DELETE',`/api/admin/gifts/${gWife}`); ok(r.s===404,'manager cannot delete petr gift');
r=await call('m','POST','/api/admin/access',{label:'x',password:'zzzz',roleId:fr}); ok(r.s===403,'manager cannot add pw');
// pw change invalidates session
r=await call('a','GET','/api/admin/data'); const famAcc=r.d.access.find(a=>a.label==='Rodina');
r=await call('a','PUT','/api/admin/access/'+famAcc.id,{...famAcc,password:'nove-heslo2'}); ok(r.s===200,'change fam pw');
r=await call('f','GET','/api/lists'); ok(r.s===401,'old family session revoked');
// csrf
r=await call('w','POST',`/api/gifts/${gJana}/reserve`,{token:T3},{headers:{origin:'https://evil.example'}}); ok(r.s===403,'cross-origin blocked');
// rate limit
for(let i=0;i<10;i++) await call('x','POST','/api/login',{password:'nope'+i});
r=await call('x','POST','/api/login',{password:'heslo3'}); ok(r.s===429,'rate limited');
// pages
r=await fetch(B+'/'); ok(r.status===200,'index served'); r=await fetch(B+'/admin'); ok(r.status===200 && (await r.text()).includes('Správa dárků'),'admin served');
