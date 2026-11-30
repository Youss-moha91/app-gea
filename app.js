/* App BUT GEA : le code de l'app (sorti de index.html pour que la Content-Security-Policy
   puisse interdire tout script écrit directement dans la page). */
{
/* ---------- Stockage (localStorage, avec repli en mémoire) ----------
   Préfixe « gea_ » : l'app R&T est sur le même site (xxx.github.io) et utilise « but_ ».
   Un navigateur partage le localStorage entre toutes les pages d'un même site : sans préfixe
   différent, les deux apps liraient et effaceraient les données l'une de l'autre. */
const mem={};
const S={
  get(k,d){try{const v=localStorage.getItem('gea_'+k);return v?JSON.parse(v):(mem[k]??d)}catch(e){return mem[k]??d}},
  raw(k,v){mem[k]=v;try{v===null?localStorage.removeItem('gea_'+k):localStorage.setItem('gea_'+k,JSON.stringify(v))}catch(e){}},
  // set = raw + on note l'heure de modification pour la synchro
  set(k,v){S.raw(k,v);if(SYNC_KEYS.includes(k)){S.raw('_mod',Date.now());schedulePush()}}
};
/* ---------- IndexedDB pour les PDF (trop lourds pour localStorage) ---------- */
let dbP=null;
const db=()=>dbP||(dbP=new Promise((ok,ko)=>{try{const r=indexedDB.open('geadb',1);r.onupgradeneeded=()=>r.result.createObjectStore('pdfs',{keyPath:'id'});r.onsuccess=()=>ok(r.result);r.onerror=()=>ko(r.error)}catch(e){ko(e)}}));
const tx=async(mode,fn)=>{const d=await db();return new Promise((ok,ko)=>{const t=d.transaction('pdfs',mode);const r=fn(t.objectStore('pdfs'));t.oncomplete=()=>ok(r&&r.result);t.onerror=()=>ko(t.error)})};
const memPdf=[];
/* ---------- Supabase : connexion par code + synchronisation ---------- */
const SB_URL='https://tlyyblrevboymnsviaxc.supabase.co'; // projet Supabase de l'app GEA
const SB_KEY='sb_publishable_AhWvS9m-LsK1nlQp5dDOCQ_Ad_iYVeX'; // clé publique (publishable) : elle peut être dans le code
const SYNC_KEYS=['notes','devoirs','edt','cards','abs','absSeuil','pdfmeta','notifPrefs','trajet','profil','sessions','objectifs','annLu','quiz','ical']; // ce qui part dans le cloud (ical = ton lien d'emploi du temps)
let sb=null,sbUser=null,syncMsg='',otpEmail='',pushT=null,syncing=false;
const localDoc=()=>{const o={};for(const k of SYNC_KEYS){const v=S.get(k,null);if(v!==null)o[k]=v}return o};
const schedulePush=()=>{if(!sbUser)return;clearTimeout(pushT);pushT=setTimeout(syncNow,1500)};
// Règle simple : la version la plus récente gagne (dernière modification locale vs cloud)
const syncNow=async()=>{
  if(!sb||!sbUser||syncing||mfa.requis)return;if(navigator.onLine===false){syncMsg='Hors ligne · synchro au retour du réseau';return}syncing=true;
  try{
    const {data,error}=await sb.from('user_data').select('data,updated_at').eq('user_id',sbUser.id).maybeSingle();
    if(error)throw error;
    const remoteT=data?Date.parse(data.updated_at):0,localT=+S.get('_mod',0);
    if(data&&remoteT>localT){
      for(const k of SYNC_KEYS)S.raw(k,data.data[k]??null);
      S.raw('_mod',remoteT);syncMsg='Données récupérées du cloud';
    }else if(!data||localT>remoteT){
      const t=localT||Date.now();S.raw('_mod',t);
      const {error:e2}=await sb.from('user_data').upsert({user_id:sbUser.id,data:localDoc(),updated_at:new Date(t).toISOString()});
      if(e2)throw e2;syncMsg='Envoyé vers le cloud';
    }else syncMsg='Déjà à jour';
    S.raw('_sync',Date.now());
    edtAuto();
    await uploadPendingPdfs();
  }catch(e){syncMsg='Erreur : '+(e.message||e)}
  syncing=false;render();
};
const sbInit=async()=>{
  if(!window.supabase||SB_URL.startsWith('__'))return;
  try{
    const client=supabase.createClient(SB_URL,SB_KEY,{auth:{persistSession:true,autoRefreshToken:true}});
    // La connexion est gardée sur l'appareil. Si le jeton a expiré et qu'il n'y a pas de réseau (métro, RER…),
    // Supabase ne peut pas le renouveler tout de suite : on NE déconnecte PAS, on garde la session et on réessaie au retour du réseau.
    let session=null,erreur=null;
    try{const r=await client.auth.getSession();session=r.data.session;erreur=r.error}catch(e){erreur=e}
    const st=sessionStockee();
    sbUser=session?.user||((erreur||navigator.onLine===false)&&st?.user)||null;
    sb=client;
    sb.auth.onAuthStateChange((ev,s)=>{
      if(s?.user)sbUser=s.user;
      else if(ev==='SIGNED_OUT'){sbUser=null;render()}   // vraie déconnexion (voulue, ou session vraiment expirée)
      if(ev==='PASSWORD_RECOVERY'){recovery=true;render()}});
    if(sbUser){await verifMfa();if(!mfa.requis){await prendreCompte(sbUser);debutSession(sbUser);syncNow()}}
    render();
  }catch(e){sb=null}
};
// Quand tu reviens sur l'app (changement d'appareil, d'onglet…), on resynchronise
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible'){syncNow();chargerAnnonces()}});

// Connexion par e-mail + mot de passe (aucun e-mail envoyé : "Confirm email" est désactivé dans Supabase)
/* ---------- Connexion obligatoire + mots de passe ---------- */
let recovery=false,oubli=false,isAdmin=null;
const cleSession=()=>{const ref=(SB_URL.match(/^https:\/\/([^.]+)\./)||[])[1];return ref?`sb-${ref}-auth-token`:null};
const sessionStockee=()=>{try{const k=cleSession();return k?JSON.parse(localStorage.getItem(k)||'null'):null}catch(e){return null}};
const sessionLocale=()=>{try{const ref=(SB_URL.match(/^https:\/\/([^.]+)\./)||[])[1];return !!ref&&localStorage.getItem(`sb-${ref}-auth-token`)!==null}catch(e){return false}};
const sbPret=()=>typeof window!=='undefined'&&!!window.supabase&&!SB_URL.startsWith('__');
// Double authentification : après le mot de passe, la session est au niveau « aal1 ».
// Si le compte a un code à 6 chiffres actif, Supabase attend « aal2 » : on demande le code avant tout.
let mfa={requis:false,facteur:null};
const verifMfa=async()=>{
  mfa={requis:false,facteur:null};
  try{const {data}=await sb.auth.mfa.getAuthenticatorAssuranceLevel();
    if(data&&data.nextLevel==='aal2'&&data.currentLevel!=='aal2'){
      const {data:f}=await sb.auth.mfa.listFactors();
      mfa={requis:true,facteur:((f&&f.totp)||[]).find(x=>x.status==='verified')?.id||null}}
  }catch(e){}
};
// Tant qu'on n'est pas connecté (ou que le code de sécurité n'a pas été tapé), on n'affiche que l'écran de connexion
const doitSeConnecter=()=>sbPret()&&(recovery||(sb?(!sbUser||mfa.requis):!sessionLocale()));
// Efface les données d'un compte sur CET appareil (déconnexion ou changement de compte)
const viderLocal=async()=>{for(const k of [...SYNC_KEYS,'_mod','_sync','_admin','annonces','edtInfos','pomo','profChat','profDoc','biblioCache','edtf','edtMaj'])S.raw(k,null);try{await tx('readwrite',s=>s.clear())}catch(e){memPdf.length=0}};
const prendreCompte=async user=>{const prev=S.get('_uid',null);if(prev&&prev!==user.id)await viderLocal();S.raw('_uid',user.id)};
const LOGO_SVG=`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="64" height="64" aria-hidden="true"><rect width="512" height="512" rx="112" fill="#1c2541"/><rect x="128" y="300" width="64" height="100" rx="10" fill="#f4f0e6"/><rect x="224" y="236" width="64" height="164" rx="10" fill="#f4f0e6"/><rect x="320" y="172" width="64" height="228" rx="10" fill="#c9a24a"/><path d="M120 250 L218 186 L300 150 L392 96" fill="none" stroke="#c9a24a" stroke-width="22" stroke-linecap="round" stroke-linejoin="round"/><circle cx="392" cy="96" r="22" fill="#c9a24a"/><rect x="104" y="408" width="304" height="14" rx="7" fill="#f4f0e6" opacity=".55"/></svg>`;
const oeil=`<label class="voir"><input type="checkbox" data-voirmdp> Afficher le mot de passe</label>`;
const vLogin=()=>{const tete=(t,st)=>`<div class="login">${LOGO_SVG}<h1 style="margin-top:18px">${t}</h1><p class="sub">${st}</p>`;
  if(oubli==='inscription')return tete('Créer ton <b>compte</b>','30 secondes et c\'est parti 🚀')+`
  <div class="card"><form class="f" data-f="signup" style="grid-template-columns:1fr">
   <label class="lab">Ton prénom<input name="prenom" autocomplete="given-name" placeholder="Ex : Sami" required></label>
   <label class="lab">Ton adresse e-mail<input name="email" type="email" autocomplete="email" placeholder="ton@email.fr" required></label>
   <label class="lab">Code de la classe<input name="code" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Demande-le à l'admin de l'app" required></label>
   <label class="lab">Choisis un mot de passe<input name="pw" type="password" autocomplete="new-password" minlength="10" placeholder="10 caractères minimum" required></label>
   <label class="lab">Retape-le pour vérifier<input name="pw2" type="password" autocomplete="new-password" minlength="10" placeholder="Le même mot de passe" required></label>
   ${oeil}<button>Créer mon compte</button></form></div>
  <div class="bascule">Tu as déjà un compte ?<button class="ghost" data-auth="connexion">Se connecter</button></div></div>`;
  if(oubli==='oubli')return tete('Mot de passe <b>oublié</b>','On t\'envoie un lien pour en choisir un nouveau')+`
  <div class="card"><form class="f" data-f="reset" style="grid-template-columns:1fr"><label class="lab">Ton adresse e-mail<input name="email" type="email" autocomplete="email" placeholder="ton@email.fr" required></label><button>Envoyer le lien</button></form>
  <p class="m" style="color:var(--mute);font-size:13px;margin:12px 0 0">Pas reçu ? Demande à l'admin de l'app de te donner un mot de passe provisoire.</p></div>
  <div class="bascule"><button class="ghost" data-auth="connexion">← Retour à la connexion</button></div></div>`;
  return tete('App <b>BUT GEA</b>','Connecte-toi pour accéder à ton espace')+`
  <div class="card"><form class="f" data-f="login" style="grid-template-columns:1fr">
   <label class="lab">Adresse e-mail<input name="email" type="email" autocomplete="email" placeholder="ton@email.fr" required></label>
   <label class="lab">Mot de passe<input name="pw" type="password" autocomplete="current-password" placeholder="Ton mot de passe" required></label>
   ${oeil}<button>Se connecter</button></form>
   <p style="margin:12px 0 0;text-align:center"><a href="#" data-auth="oubli" style="color:var(--cy)">Mot de passe oublié ?</a></p></div>
  <div class="bascule">Première fois sur l'app ?<button data-auth="inscription">Créer un compte</button></div>
  <p class="m" style="color:var(--mute);font-size:13px;text-align:center;margin-top:16px">Tes données sont privées : personne d'autre ne peut les voir.</p></div>`};
// Écran « Code de sécurité » : demandé à la connexion quand la double authentification est active
const vCodeMfa=()=>`<div class="login">${LOGO_SVG}<h1 style="margin-top:18px">Code de <b>sécurité</b></h1><p class="sub">Ouvre ton application d'authentification et tape le code à 6 chiffres affiché pour « App BUT GEA ».</p>
  <div class="card"><form class="f" data-f="mfacode" style="grid-template-columns:1fr">
   <input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="123456" required style="font-size:24px;letter-spacing:6px;text-align:center">
   <button>Valider</button></form>
   ${mfa.facteur?'':'<p class="m ko" style="margin:8px 0 0">Aucun code actif trouvé pour ce compte : déconnecte-toi puis reconnecte-toi.</p>'}
   <p class="m" style="color:var(--mute);font-size:13px;margin:10px 0 0">Téléphone perdu ? Demande à l'admin de l'app de réinitialiser ta double authentification.</p></div>
  <div class="bascule"><button class="ghost" data-logout>Se déconnecter</button></div></div>`;
// Carte « Double authentification » (dans Moi, et sur l'écran bloquant du compte admin)
let mfaEtat={charge:false,actif:false,enroll:null,busy:false};
const chargerMfa=async()=>{try{const {data}=await sb.auth.mfa.listFactors();mfaEtat.actif=((data&&data.totp)||[]).some(f=>f.status==='verified')}catch(e){}mfaEtat.charge=true;render()};
const qrSur=s=>/^data:image\/svg\+xml[;,]/.test(String(s||''))?s:'';   // on n'affiche QUE l'image fournie par Supabase
const mfaCard=()=>{
  if(!sbUser)return '';
  if(!mfaEtat.charge){chargerMfa();return `<div class="card" style="margin-bottom:16px"><h2>Double authentification</h2><p class="empty">Chargement…</p></div>`}
  let corps;
  if(mfaEtat.actif)corps=`<p style="margin:0 0 10px"><b class="ok">✓ Activée.</b> À chaque connexion, l'app te demande le code à 6 chiffres de ton application d'authentification.</p><button class="ghost" data-mfa="off">Désactiver</button>`;
  else if(mfaEtat.enroll){const e=mfaEtat.enroll;corps=`<ol style="margin:0 0 12px;padding-left:20px;line-height:1.6">
     <li>Installe une application d'authentification (Google Authenticator, Microsoft Authenticator, 2FAS…).</li>
     <li>Dans l'application, scanne ce QR code${qrSur(e.qr)?'':' (ou tape la clé ci-dessous)'} :</li></ol>
     ${qrSur(e.qr)?`<div style="background:#fff;border-radius:12px;padding:10px;width:max-content;margin:0 auto 10px"><img src="${esc(qrSur(e.qr))}" alt="QR code à scanner" width="180" height="180"></div>`:''}
     <p class="m" style="color:var(--mute);font-size:13px;margin:0 0 12px;text-align:center">Pas de caméra ? Clé à taper : <code style="user-select:all;overflow-wrap:anywhere">${esc(e.secret)}</code></p>
     <form class="f" data-f="mfaactiver" style="grid-template-columns:1fr auto"><input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="Code à 6 chiffres" required><button>Activer</button></form>
     <button class="ghost" data-mfa="annuler">Annuler</button>`}
  else corps=`<p class="m" style="color:var(--mute);margin:0 0 12px">En plus du mot de passe, l'app te demandera un code à 6 chiffres qui change toutes les 30 secondes, affiché par une application sur ton téléphone. Même si quelqu'un vole ton mot de passe, il ne pourra pas entrer.</p><button data-mfa="on" ${mfaEtat.busy?'disabled':''}>Activer la double authentification</button>`;
  return `<div class="card" style="margin-bottom:16px"><h2>Double authentification 🔑</h2>${corps}</div>`};
// Compte admin sans double authentification : panneau bloqué tant qu'elle n'est pas active
const vAdminMfa=()=>`<div class="login" style="text-align:left">${LOGO_SVG}<h1 style="margin-top:18px">Compte <b>admin</b></h1>
  <p class="sub">Pour ouvrir le panneau admin, active d'abord la double authentification. Sans elle, un mot de passe volé suffirait pour contrôler toute l'app.</p>
  ${mfaCard()}<div class="bascule"><button class="ghost" data-logout>Se déconnecter</button></div></div>`;
const vNouveauMdp=()=>`<div class="login">${LOGO_SVG}<h1 style="margin-top:18px">Nouveau <b>mot de passe</b></h1><p class="sub">Choisis ton nouveau mot de passe</p>
  <div class="card"><form class="f" data-f="newpw" style="grid-template-columns:1fr"><input name="pw" type="password" autocomplete="new-password" minlength="10" placeholder="Nouveau mot de passe" required><input name="pw2" type="password" autocomplete="new-password" minlength="10" placeholder="Confirme-le" required><button>Enregistrer</button></form></div></div>`;
const changerMdp=async(pw,pw2)=>{
  if(pw!==pw2){toast('Les deux mots de passe sont différents');return false}
  if(pw.length<10){toast('10 caractères minimum');return false}
  const {error}=await sb.auth.updateUser({password:pw});
  if(error){toast('Erreur : '+error.message);return false}
  toast('Mot de passe changé ✓');return true;
};
const securiteCard=()=>!sbUser?'':`<div class="card" style="margin-bottom:16px"><h2>Sécurité 🔐</h2><form class="f" data-f="chpw" style="grid-template-columns:1fr"><input name="pw" type="password" autocomplete="new-password" minlength="10" placeholder="Nouveau mot de passe (10 caractères min.)" required><input name="pw2" type="password" autocomplete="new-password" minlength="10" placeholder="Confirme-le" required><button>Changer le mot de passe</button></form>
  <p class="m" style="color:var(--mute);font-size:13px;margin:0 0 10px">Tu as perdu un téléphone, ou tu t'es connecté sur un ordinateur qui n'est pas à toi ?</p>
  <button class="ghost" data-logoutall style="width:100%">Se déconnecter de tous les appareils</button></div>${mfaCard()}`;
// Espace admin : visible seulement si le Worker confirme que tu es l'admin (ADMIN_ID)
const apiBase=()=>API0.replace(/\/+$/,'');   // une seule adresse possible : le jeton de connexion ne part jamais ailleurs
const appelAdmin=async(chemin,corps)=>{const {data:{session}}=await sb.auth.getSession();
  const r=await fetch(apiBase()+chemin,{method:corps?'POST':'GET',headers:{Authorization:'Bearer '+session.access_token,'Content-Type':'application/json'},body:corps?JSON.stringify(corps):undefined});
  return {ok:r.ok,status:r.status,d:await r.json().catch(()=>({}))}};
// Est-ce le compte admin ? On garde la réponse sur l'appareil pour afficher le bon écran tout de suite, puis le Worker confirme.
const checkAdmin=async()=>{if(!sbUser)return;const avant=isAdmin;
  try{const {ok,d}=await appelAdmin('/api/admin/etat');isAdmin=ok?true:d.mfa?'mfa':false;if(ok)adm=d}catch(e){if(isAdmin===null)isAdmin=false;if(!isAdmin)chargerAnnonces();return}
  S.raw('_admin',isAdmin===true?sbUser.id:null);if(isAdmin!==avant){buildNav();if(isAdmin===true&&!AV[location.hash.slice(1)])location.hash='#annonces';render()}else if(isAdmin)render();
  if(!isAdmin)chargerAnnonces()};
// Déconnexion : sur cet appareil, ou partout (« global » invalide toutes les sessions du compte)
const deconnexion=async global=>{
  if(!mfa.requis)await syncNow();
  try{await sb.auth.signOut(global?{scope:'global'}:undefined)}catch(e){}
  sbUser=null;isAdmin=null;adm=null;mfa={requis:false,facteur:null};mfaEtat={charge:false,actif:false,enroll:null,busy:false};
  await viderLocal();S.raw('_uid',null);buildNav();location.hash='';syncMsg='';toast(global?'Déconnecté de tous les appareils':'Déconnecté');render()};
const debutSession=user=>{isAdmin=S.get('_admin',null)===user.id?true:null;buildNav();checkAdmin()};


const erreurAuth=m=>/invalid login|invalid_credentials/i.test(m)?'E-mail ou mot de passe incorrect'
  :/already registered|already exists/i.test(m)?'Cette adresse a déjà un compte : clique sur « Se connecter »'
  :/signups? (not allowed|disabled)/i.test(m)?'Les inscriptions sont fermées pour l\'instant : demande à l\'admin de l\'app'
  :/banned/i.test(m)?'Ce compte est désactivé : contacte l\'admin'
  :/rate limit|too many/i.test(m)?'Trop d\'essais, attends une minute'
  :/password/i.test(m)?'Mot de passe refusé : 10 caractères minimum'
  :/email/i.test(m)?'Adresse e-mail invalide':'Erreur : '+m;
// Les inscriptions libres sont fermées dans Supabase : un compte se crée seulement par le Worker,
// avec le code de la classe. Ensuite on se connecte normalement.
const login=async(email,password,create,prenom,code)=>{
  if(create){
    let r,d={};
    try{r=await fetch(apiBase()+'/api/inscription',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email,password,code})});d=await r.json().catch(()=>({}))}
    catch(e){toast('Pas de réseau : réessaie');return}
    if(!r.ok){toast(d.erreur||'Inscription impossible');return}
  }
  const {data,error}=await sb.auth.signInWithPassword({email,password});
  if(error){toast(erreurAuth(error.message));return}
  sbUser=data.user;oubli=false;
  if(create&&prenom)S.raw('_prenomInscription',prenom);
  await verifMfa();
  if(mfa.requis){render();return}               // compte protégé : on demande d'abord le code à 6 chiffres
  await apresConnexion(create?`Bienvenue${prenom?' '+prenom:''} 👋`:'Connecté ✓');
};
// Ce qui se passe une fois la connexion COMPLÈTE (mot de passe + code si la double authentification est active)
const apresConnexion=async msg=>{
  await prendreCompte(sbUser);
  const pr=S.get('_prenomInscription',null);if(pr){S.set('profil',{...profil(),prenom:pr});S.raw('_prenomInscription',null)}
  debutSession(sbUser);if(msg)toast(msg);location.hash='';render();syncNow();
};
const syncCard=()=>{
  if(!sb)return `<div class="card"><h2>Synchronisation</h2><p class="empty">${SB_URL.startsWith('__')?'Supabase pas encore configuré.':'Synchronisation indisponible ici (ouvre l\'app depuis ton site GitHub).'}</p></div>`;
  if(!sbUser)return `<div class="card"><h2>Synchronisation ☁</h2><p class="m" style="color:var(--mute);margin:0 0 12px">Connecte-toi pour retrouver tes notes, devoirs et guides sur iPhone et PC.</p>
    <form class="f" data-f="login"><input name="email" type="email" autocomplete="email" placeholder="ton@email.fr" required><input name="pw" type="password" autocomplete="current-password" placeholder="Mot de passe" required><button>Se connecter</button></form></div>`;
  const last=S.get('_sync',0);
  return `<div class="card"><h2>Synchronisation ☁</h2><div class="row"><span class="t">${esc(sbUser.email)}<div class="m">${syncing?'Synchronisation…':esc(syncMsg)||'Connecté'}${last?' · '+new Date(last).toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'}):''}</div></span><button class="ghost" data-syncnow style="min-height:36px;padding:0 12px">↻</button><button class="ghost" data-logout style="min-height:36px;padding:0 12px;font-size:14px">Déconnexion</button></div></div>`;
};

/* ---------- Notifications (rappels du soir à 19h) ---------- */
const VAPID_PUBLIC='BGO4fEOvbc-PAH_OH2MFnb-Asa4IytV0n5sIxmj35DifBIFC5qWfD7jTAN0KGHV2YNASg5GyR6OPV6GEVia_RtU'; // clé publique : sert à prouver que les notifs viennent de TON Worker
const pushOK=()=>'serviceWorker' in navigator&&typeof PushManager!=='undefined'&&typeof Notification!=='undefined';
const isIOS=()=>/iPhone|iPad|iPod/.test(navigator.userAgent||'');
const isStandalone=()=>(typeof matchMedia!=='undefined'&&matchMedia('(display-mode: standalone)').matches)||navigator.standalone===true;
const b64ToBytes=s=>{s=s.replace(/-/g,'+').replace(/_/g,'/');while(s.length%4)s+='=';return Uint8Array.from(atob(s),c=>c.charCodeAt(0))};
let pushOn=null,pushBusy=false;
const checkPush=async()=>{if(!pushOK())return;try{const r=await navigator.serviceWorker.getRegistration();const s=r&&await r.pushManager.getSubscription();pushOn=!!s}catch(e){pushOn=false}render()};
const enablePush=async()=>{
  try{
    const perm=await Notification.requestPermission();        // la fenêtre « Autoriser les notifications ? »
    if(perm!=='granted'){toast('Notifications refusées dans les réglages');return}
    pushBusy=true;render();
    const reg=await navigator.serviceWorker.ready;
    const sub=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:b64ToBytes(VAPID_PUBLIC)});
    const j=sub.toJSON();                                     // adresse d'envoi + clés de chiffrement de CE téléphone
    const {error}=await sb.from('push_subs').upsert({endpoint:j.endpoint,user_id:sbUser.id,p256dh:j.keys.p256dh,auth:j.keys.auth});
    if(error)throw error;
    pushOn=true;toast('Notifications activées 🔔');
  }catch(e){toast('Erreur : '+(e.message||e))}
  pushBusy=false;render();
};
const disablePush=async()=>{
  try{const reg=await navigator.serviceWorker.getRegistration();const s=reg&&await reg.pushManager.getSubscription();
    if(s){await sb.from('push_subs').delete().eq('endpoint',s.endpoint);await s.unsubscribe()}}catch(e){}
  pushOn=false;toast('Notifications désactivées');render();
};
const testPush=async()=>{
  try{const {data:{session}}=await sb.auth.getSession();
    const r=await fetch(apiBase()+'/api/notif-test',{method:'POST',headers:{Authorization:'Bearer '+session.access_token}});
    const d=await r.json().catch(()=>({}));
    toast(r.ok?(d.envoye?'Notif envoyée, regarde ton écran 👀':'Aucun appareil abonné'):'Erreur : '+(d.erreur||r.status));
  }catch(e){toast('Erreur : '+(e.message||e))}
};
const notifCard=()=>{
  if(!sb||!sbUser)return '';
  let body;
  if(!pushOK())body=isIOS()&&!isStandalone()?'<p class="m" style="color:var(--warn);margin:0">Sur iPhone, les notifications ne marchent que dans l\'app installée : Safari → Partager → « Sur l\'écran d\'accueil », puis ouvre l\'app depuis son icône.</p>':'<p class="empty">Ce navigateur ne gère pas les notifications.</p>';
  else{const p={cours:true,ds:true,dev:true,trajet:true,edt:true,annonces:true,...S.get('notifPrefs',{})};
    const opt=(k,l)=>`<label style="display:flex;align-items:center;gap:10px;min-height:40px"><input type="checkbox" data-pref="${k}" ${p[k]?'checked':''}> ${l}</label>`;
    body=`<p class="m" style="color:var(--mute);margin:0 0 8px">Chaque soir à 19h, un résumé de ta journée de demain (seulement s'il y a quelque chose).</p>
    ${opt('annonces','Annonces 📣')}${opt('edt','Changements d\'emploi du temps 📅')}${opt('cours','Mon premier cours')}${opt('trajet','Mon heure de départ 🚆')}${opt('ds','Mes DS')}${opt('dev','Mes devoirs à rendre')}
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">${pushOn?'<button class="ghost" data-pushtest>Envoyer un test</button><button class="ghost" data-pushoff>Désactiver</button>':`<button data-pushon ${pushBusy?'disabled':''}>${pushBusy?'Activation…':'Activer les notifications'}</button>`}</div>`}
  return `<div class="card" style="margin-top:16px"><h2>Rappels du soir 🔔</h2>${body}</div>`;
};

/* ---------- PDF dans le cloud ---------- */
const pdfPath=id=>`${sbUser.id}/${id}.pdf`;
const uploadPendingPdfs=async()=>{
  if(!sbUser)return;const meta=S.get('pdfmeta',[]);let changed=false;
  for(const m of meta.filter(m=>!m.cloud)){
    let p;try{p=await tx('readonly',s=>s.get(m.id))}catch(e){p=memPdf.find(x=>x.id===m.id)}
    if(!p)continue;
    const {error}=await sb.storage.from('guides').upload(pdfPath(m.id),p.blob,{contentType:'application/pdf',upsert:true});
    if(!error){m.cloud=true;changed=true}
  }
  if(changed)S.set('pdfmeta',meta);
};

const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const uid=()=>Date.now().toString(36)+Math.random().toString(36).slice(2,6);
const $=s=>document.querySelector(s);
const toast=m=>{const t=$('#toast');t.textContent=m;t.classList.add('on');clearTimeout(toast.h);toast.h=setTimeout(()=>t.classList.remove('on'),1800)};
// BUT GEA : en attendant le tableau officiel des coefficients, toutes les matières comptent pour 1
// dans une seule moyenne. Quand tu as le tableau, il suffit de changer UES et les {G:1} ci-dessous.
const UES={G:'Moyenne générale'};
// code interne, nom court, intitulé, coef, mots qui permettent de reconnaître la matière (titre ADE, module d'un devoir…)
// L'ordre compte : la 1re matière qui correspond gagne (« Outils numériques de communication » avant « Communication »)
// Numéro de séance venu d'ADE (calculé par le Worker) : « 4e sur 8 », « 1re sur 8 », « dernière »
const ordinal=n=>n===1?'1re':n+'e';
const seanceTxt=c=>c.seances>1?`${ordinal(c.seance)} sur ${c.seances}${c.seance===c.seances?' (dernière)':''}`:'';
const nomCourt=c=>(MODS.find(x=>x[0]===c)||[,c])[1];   // « FISCA » → « Fiscalité » (pour l'affichage)
const nomComplet=(k,l)=>k===l?l:k+' · '+l;   // « Compta · Comptabilité », mais « Fiscalité » tout court
const MODS=[
 ['COMPTA','Compta','Comptabilité',{G:1},/compta/],
 ['FISCA','Fiscalité','Fiscalité',{G:1},/fisca/],
 ['CG','Contrôle de gestion','Contrôle de gestion',{G:1},/controle de gestion/],
 ['FIN','Finance','Finance',{G:1},/financ/],
 ['MATHS','Maths','Mathématiques de gestion',{G:1},/math/],
 ['OND','Outils num. gestion','Outils numériques de gestion',{G:1},/outils num.*gestion/],
 ['ONC','Outils num. com.','Outils numériques de communication',{G:1},/outils num.*communication/],
 ['MGT','Management','Fondamentaux du management',{G:1},/manag/],
 ['ECO','Économie','Économie',{G:1},/econom/],
 ['ENV','Env. socio-éco','Environnement socio-économique',{G:1},/env(\.|ironnement)? ?socio/],
 ['IDROIT','Intro au droit','Introduction au droit',{G:1},/intro.*droit/],
 ['DROIT','Droit des affaires','Droit des affaires',{G:1},/droit/],
 ['MKT','Marketing','Marketing',{G:1},/marketing/],
 ['RH','RH','Ressources humaines',{G:1},/(^|[^a-z])rh([^a-z]|$)|ressources humaines/],
 ['PSY','Psycho. sociale','Psychologie sociale',{G:1},/psycho/],
 ['COM','Communication','Expression et communication',{G:1},/communication/],
 ['ANG','Anglais','LV1 Anglais',{G:1},/anglais/],
 ['ESP','Espagnol','LV2 Espagnol',{G:1},/espagnol/],
 ['GP','Gestion de projet','Gestion de projet',{G:1},/gest(ion)?( de)? proj/],
 ['PPP','PPP','Projet personnel et professionnel',{G:1},/ppp|projet perso/],
 ['VOLT','Voltaire','Certification Voltaire',{G:1},/voltaire/],
 ['ENQ','Enquête','Enquête',{G:1},/enquete/],
 ['SAE11','SAÉ 11','SAÉ 1.1',{G:1},/sa[eé] ?1\.?1\b/],
 ['SAE12','SAÉ 12','SAÉ 1.2',{G:1},/sa[eé] ?1\.?2\b/],
 ['SAE21','SAÉ 21','SAÉ 2.1',{G:1},/sa[eé] ?2\.?1\b/],
 ['SAE22','SAÉ 22','SAÉ 2.2',{G:1},/sa[eé] ?2\.?2\b/],
 ['SAEPF','SAÉ PF','SAÉ Portfolio',{G:1},/sa[eé] ?pf|portfolio/]];
const JOURS=['Dimanche','Lundi','Mardi','Mercredi','Jeudi','Vendredi','Samedi'];
const today=()=>{const d=new Date();d.setHours(0,0,0,0);return d};
const daysTo=s=>Math.round((new Date(s+'T00:00')-today())/864e5);
const fmtD=s=>new Date(s+'T00:00').toLocaleDateString('fr-FR',{weekday:'short',day:'numeric',month:'short'});

/* ---------- Navigation ---------- */
const ic={
 accueil:'<path d="M3 11l9-7 9 7v9a1 1 0 01-1 1h-5v-6H9v6H4a1 1 0 01-1-1z"/>',
 edt:'<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
 notes:'<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
 devoirs:'<path d="M9 11l3 3 8-8"/><path d="M20 12v7a2 2 0 01-2 2H6a2 2 0 01-2-2V5a2 2 0 012-2h9"/>',
 revisions:'<path d="M4 19V5a2 2 0 012-2h13v16H6a2 2 0 00-2 2zm0 0a2 2 0 002 2h13"/>',
 reseau:'<circle cx="12" cy="5" r="2"/><circle cx="5" cy="19" r="2"/><circle cx="19" cy="19" r="2"/><path d="M12 7v5M12 12l-6 5M12 12l6 5"/>',
 etudes:'<path d="M4 19V5a2 2 0 012-2h13v16H6a2 2 0 00-2 2zm0 0a2 2 0 002 2h13"/><path d="M9 8h6M9 12h4"/>',
 moi:'<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7"/>',
 annonces:'<path d="M3 11v2a1 1 0 001 1h3l5 4V6L7 10H4a1 1 0 00-1 1zM16 8a5 5 0 010 8M19 5a9 9 0 010 14"/>',
 infos:'<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M12 14v4M12 12.5v.01"/>',
 comptes:'<circle cx="9" cy="8" r="3.5"/><path d="M2 21c0-3.9 3.1-6 7-6s7 2.1 7 6M16 4.5a3.5 3.5 0 010 7M22 21c0-3-1.6-5-4.5-5.7"/>',
 stats:'<path d="M4 20V14M10 20V8M16 20V11M22 20H2M4 9l6-5 6 4 6-5"/>',
 biblio:'<path d="M4 4h4v16H4zM10 4h4v16h-4zM16 5l3.8-1 3.2 15.5-3.8 1z"/>'
};
const NAV=[['accueil','Accueil'],['edt','EDT'],['notes','Notes'],['etudes','Études'],['moi','Moi']];
// Devoirs et Révisions sont regroupés dans l'onglet « Études » (les anciens liens #devoirs… marchent toujours)
const SOUS_ETUDES={devoirs:'Devoirs',revisions:'Révisions'};
let etudesTab='devoirs';
const profil=()=>({prenom:'',groupe:'',...S.get('profil',{})});
const buildNav=()=>{$('#nav').innerHTML='<div class="brand"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="32" height="32" style="vertical-align:-8px;margin-right:10px"><rect width="512" height="512" rx="112" fill="#1c2541"/><rect x="128" y="300" width="64" height="100" rx="10" fill="#f4f0e6"/><rect x="224" y="236" width="64" height="164" rx="10" fill="#f4f0e6"/><rect x="320" y="172" width="64" height="228" rx="10" fill="#c9a24a"/><path d="M120 250 L218 186 L300 150 L392 96" fill="none" stroke="#c9a24a" stroke-width="22" stroke-linecap="round" stroke-linejoin="round"/><circle cx="392" cy="96" r="22" fill="#c9a24a"/><rect x="104" y="408" width="304" height="14" rx="7" fill="#f4f0e6" opacity=".55"/></svg>BUT<span>_GEA</span></div>'+(isAdmin?ADMIN_NAV:NAV).map(([k,l])=>`<a href="#${k}" data-k="${k}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ic[k]}</svg>${l}</a>`).join('');try{majBadge()}catch(e){}};
buildNav();

/* ---------- Calculs de moyennes ---------- */
// "Comptabilité_S2_C", "compta", "Gest proj" → code interne ("COMPTA", "GP") ; un code déjà interne est gardé
const normMod=s=>{s=String(s||'').trim();if(MODS.some(x=>x[0]===s))return s;const t=norm(s).replace(/_/g,' ');for(const m of MODS)if(m[4].test(t))return m[0];return null};
// Les anciennes notes (avant les coefficients officiels) sont converties à la lecture
const notesList=()=>S.get('notes',[]).map(n=>n.mod!==undefined?n:{...n,mod:normMod(n.module),eval:'Éval',poids:1}).map(n=>({...n,mod:MODS.some(x=>x[0]===n.mod)?n.mod:null}));
// Moyenne d'une matière : moyenne pondérée de ses évals
const modAvg=(code,liste)=>{const l=(liste||notesList()).filter(n=>n.mod===code),p=l.reduce((a,n)=>a+ +n.poids,0);return p?l.reduce((a,n)=>a+n.note*n.poids,0)/p:null};
// Moyenne d'une UE : moyenne des matières notées, pondérée par leur coef dans cette UE
const ueAvg=(u,skip,liste)=>{let s=0,c=0;for(const [code,,,co] of MODS){if(!co[u]||code===skip)continue;const m=modAvg(code,liste);if(m===null)continue;s+=m*co[u];c+=co[u]}return {m:c?s/c:null,c,s}};
const ueAvgs=()=>Object.keys(UES).map(u=>({u,m:ueAvg(u).m}));
const genAvg=()=>{const v=ueAvgs().filter(x=>x.m!==null);return v.length?v.reduce((a,x)=>a+x.m,0)/v.length:null};
const fx=n=>n===null?'—':n.toFixed(2).replace('.',',');

/* ---------- Vues ---------- */
const V={};
const pad=n=>String(n).padStart(2,'0');
const isoDay=d=>`${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
const rowCours=(c,day,i,now)=>`<div class="row ${now?'cur':''}" ${day?`data-cday="${day}" data-ci="${i}"`:''}><span class="time">${esc(c.debut)}–${esc(c.fin)}</span><span class="t">${esc(c.titre)}<div class="m">${esc([c.salle,c.prof].filter(Boolean).join(' · '))}</div></span><span class="tag ${c.type==='Info'?'':'cy'}">${esc(c.type||'—')}</span></div>`;
const API0='https://app-gea.myf-youssouf91.workers.dev'; // adresse du Worker de l'app GEA
/* ---------- Modifier, annuler, préremplir ---------- */
let editing=null,prefill={},lastDel=null;            // editing = {k:'devoirs', id:'…'} quand on corrige un élément
const enEdition=k=>editing&&editing.k===k?(k==='notes'?notesList():S.get(k,[])).find(x=>x.id===editing.id)||null:null;
const valeurs=k=>enEdition(k)||prefill[k]||{};     // valeurs à mettre dans le formulaire
const sel=(a,b)=>String(a)===String(b)?'selected':'';
const boutonsForm=k=>enEdition(k)?`<button>Enregistrer</button><button type="button" class="ghost" data-cancel>Annuler</button>`:'<button>Ajouter</button>';
const btnEdit=(k,id)=>`<button class="x" data-edit="${k}" data-id="${esc(id)}" aria-label="Modifier" style="font-size:16px">✎</button>`;
const showUndo=msg=>{$('#undomsg').textContent=msg;const u=$('#undo');u.classList.add('on');clearTimeout(showUndo.h);showUndo.h=setTimeout(()=>u.classList.remove('on'),5000)};
let edtWeek='',loading=false;
// L'app envoie le lien iCal de l'utilisateur au Worker, qui télécharge le fichier ADE
// et renvoie TOUTE l'année découpée en semaines. On range chaque semaine sous la date de son lundi.
let edtErr='';
const loadEdt=async(force=false)=>{
  const url=S.get('ical','');if(!url||loading)return;
  if(!sb||!sbUser){edtErr=sb?'Connecte-toi pour charger ton emploi du temps':'L\'app n\'est pas reliée à Supabase (SB_URL / SB_KEY à remplir dans index.html)';if(force)toast(edtErr);render();return}
  loading=true;if(location.hash==='#edt')render();
  try{const {data:{session}}=await sb.auth.getSession();
    const r=await fetch(apiBase()+'/api/ical',{method:'POST',headers:{Authorization:'Bearer '+session.access_token,'Content-Type':'application/json'},body:JSON.stringify({url,force:!!force})});
    const d=await r.json().catch(()=>({}));if(!r.ok||d.erreur)throw new Error(d.erreur||'erreur '+r.status);
    const liste=d.semaines.map(w=>({num:w.lundi,lundi:w.lundi})),all={};
    for(const w of d.semaines)all[w.lundi]={semaine:w.semaine,lundi:w.lundi,semaines:liste,cours:w.cours,maj:d.maj};
    if(S.get('ical','')===url){S.raw('edtf',all);S.raw('edtMaj',d.maj)}   // le lien n'a pas changé entre-temps
    edtErr=d.nb?'':'Le lien marche, mais il ne contient aucun cours : dans ADE, refais l\'export en choisissant une période qui couvre toute l\'année.';
    if(force)toast(d.nb?`Emploi du temps à jour ✓ (${d.nb} cours)`:'Aucun cours dans ce lien')}
  catch(e){edtErr='Emploi du temps indisponible : '+(e.message||e);if(force||!Object.keys(S.get('edtf',{})).length)toast(edtErr)}
  loading=false;render();
};
// Rafraîchit tout seul si les cours ont plus d'1 h (appelé après chaque synchro et au retour du réseau)
const edtAuto=()=>{const t=S.get('edtMaj','');if(S.get('ical','')&&(!t||Date.now()-new Date(t)>36e5))loadEdt()};
V.accueil=()=>{
  const d=new Date(),p=profil(),dv=S.get('devoirs',[]);
  // « À venir » : DS et devoirs non faits, du plus proche au plus lointain (4 max)
  const avenir=dv.filter(x=>!x.done&&daysTo(x.date)>=0).sort((a,b)=>a.date.localeCompare(b.date)).slice(0,4);
  const g=genAvg(),due=dueCount(),nj=absStats().nj;
  return `<h1>Salut${p.prenom?` <b>${esc(p.prenom)}</b>`:' 👋'}</h1><p class="sub">${JOURS[d.getDay()]} ${d.toLocaleDateString('fr-FR',{day:'numeric',month:'long'})}${p.groupe?' · '+esc(p.groupe):''}</p>
  ${(()=>{const nl=nonLues();return nl.length?`<div class="card ann" style="margin-bottom:16px"><h2>📣 ${nl.length>1?nl.length+' nouvelles annonces':'Nouvelle annonce'}</h2><b>${esc(nl[0].titre)}</b><p class="m" style="margin:6px 0 12px;white-space:pre-wrap">${esc(nl[0].texte)}</p><div style="display:flex;gap:8px"><button data-annlu>Lu ✓</button>${nl.length>1?'<button class="ghost" data-goto="moi">Tout voir</button>':''}</div></div>`:''})()}
  <div id="livewrap" style="margin-bottom:16px">${liveCard()}</div>${[isoDay(d),addD(isoDay(d),1)].flatMap(infosDu).map(i=>infoHtml(i,true)).join('')}${planCard()}${trajetCard()}
  <div class="card" style="margin-bottom:16px"><h2>À venir</h2>${avenir.length?avenir.map(x=>{const j=daysTo(x.date);return `<div class="row"><span class="t">${esc(x.titre)}<div class="m">${esc(x.module)} · ${fmtD(x.date)}</div></span>${x.type==='DS'?'<span class="tag ds">DS</span>':''}<span class="tag ${j<=2?'ds':'cy'}">${j===0?"auj.":'J-'+j}</span></div>`}).join(''):'<p class="empty">Rien à rendre. Profite 😎</p>'}</div>
  <div class="tiles">
   <a class="tile" href="#notes"><span>Moyenne</span><b class="${g!==null&&g<10?'ko':'ok'}">${fx(g)}</b></a>
   <a class="tile" href="#revisions" data-gofc><span>À réviser</span><b style="color:var(--cy)">${due}</b></a>
   <a class="tile" href="#notes" data-goabs><span>Abs. non just.</span><b class="${nj?'ko':''}">${nj?fh(nj):'0'}</b></a>
  </div>`;
};


/* ---------- Accueil vivant : le cours en cours ou le prochain ---------- */
const duree=m=>m<60?`${m} min`:`${Math.floor(m/60)}h${m%60?pad(m%60):''}`;
const liveCard=()=>{
  const d=new Date(),today=isoDay(d),nm=d.getHours()*60+d.getMinutes(),cs=coursDu(today);
  const ci=cs.findIndex(c=>toMin(c.debut)<=nm&&nm<toMin(c.fin)),ni=cs.findIndex(c=>toMin(c.debut)>nm);
  const info=c=>`<b style="font-size:17px">${esc(c.titre)}</b><div class="m" style="color:var(--mute);margin-top:2px">${esc([c.salle,c.prof,c.type,c.seances>1?'séance '+c.seance+'/'+c.seances:''].filter(Boolean).join(' · '))}</div>`;
  if(ci>=0){const c=cs[ci],a=toMin(c.debut),b=toMin(c.fin),p=Math.round((nm-a)/(b-a)*100);
    return `<div class="card live" style="--c:${colorOf(c.code||c.titre)}" data-cday="${today}" data-ci="${ci}"><h2 style="margin:0">● En cours</h2><div class="when">fin dans ${duree(b-nm)}</div>${info(c)}<div class="bar" style="margin-top:12px"><i style="width:${p}%;background:var(--c)"></i></div><p class="m" style="color:var(--mute);font-size:13px;margin:6px 0 0">${esc(c.debut)} → ${esc(c.fin)}${ni>=0?` · ensuite ${esc(cs[ni].code||cs[ni].titre)} à ${esc(cs[ni].debut)}`:''}</p></div>`}
  if(ni>=0){const c=cs[ni],w=toMin(c.debut)-nm;
    return `<div class="card live" style="--c:${colorOf(c.code||c.titre)}" data-cday="${today}" data-ci="${ni}"><h2 style="margin:0">Prochain cours</h2><div class="when">${w<=120?'dans '+duree(w):'à '+esc(c.debut.replace(':','h'))}</div>${info(c)}</div>`}
  // Plus rien aujourd'hui : on cherche le prochain jour avec cours
  for(let k=1;k<=7;k++){const day=addD(today,k),l=coursDu(day);if(l.length){const c=l[0],nom=k===1?'Demain':new Date(day+'T12:00').toLocaleDateString('fr-FR',{weekday:'long'});
    return `<div class="card live" style="--c:${colorOf(c.code||c.titre)}" data-cday="${day}" data-ci="0"><h2 style="margin:0">${cs.length?'Journée terminée 🎉':'Pas de cours aujourd\'hui'}</h2><div class="when" style="text-transform:capitalize">${nom} ${esc(c.debut.replace(':','h'))}</div>${info(c)}</div>`}}
  return S.get('ical','')?`<div class="card live"><h2 style="margin:0">Emploi du temps</h2><p class="empty">Aucun cours dans les 7 prochains jours 🌴</p></div>`
    :`<a class="card hint" href="#moi">📅 Ajoute le lien iCal de ton emploi du temps dans <b>Moi</b> pour voir tes cours ici →</a>`;
};
// Toutes les 30 s, on met à jour SEULEMENT cette carte (pour ne pas effacer un formulaire en cours)
setInterval(()=>{const w=$('#livewrap');if(w&&(location.hash||'#accueil')==='#accueil')w.innerHTML=liveCard()},30000);

/* ---------- Mon trajet (Île-de-France Mobilités, via le Worker) ---------- */
let trajetEdit=false,trajetMode='auto',trajetRes={};
const trajetCfg=()=>S.get('trajet',null);          // {de, vers, marge} : rangé dans TES données privées (Supabase), pas dans le code
const hm=m=>`${pad(Math.floor(m/60))}:${pad(m%60)}`;
// Le prochain « premier cours de la journée » à atteindre
const cibleTrajet=()=>{const d=new Date(),today=isoDay(d),nm=d.getHours()*60+d.getMinutes();
  for(let k=0;k<=7;k++){const day=addD(today,k),l=coursDu(day);if(!l.length)continue;if(k===0&&toMin(l[0].debut)<=nm)continue;return {day,c:l[0]}}return null};
const urlTrajet=(sens,day,heure,retour)=>{const t=trajetCfg(),a=retour?t.vers:t.de,b=retour?t.de:t.vers;return apiBase()+`/api/trajet?de=${encodeURIComponent(a)}&vers=${encodeURIComponent(b)}&date=${day}&heure=${heure}&sens=${sens}`};
// Aller ou retour ? Avant (ou loin de) tes cours → aller ; pendant et jusqu'à 3 h après ton dernier cours → retour
const modeAuto=()=>{const d=new Date(),nm=d.getHours()*60+d.getMinutes(),l=coursDu(isoDay(d));
  return l.length&&nm>=toMin(l[0].debut)-30&&nm<=toMin(l[l.length-1].fin)+180?'retour':'aller'};
const modeTrajet=()=>trajetMode==='auto'?modeAuto():trajetMode;
const voieHtml=e=>e.voie?`<span class="voie">voie ${esc(e.voie)}</span>`:'';
// Petit cache en mémoire : 1 min pour les départs en temps réel, 10 min pour « quand partir »
const fetchTrajet=async u=>{const now=Date.now(),c=trajetRes[u];if(c&&now-c.t<(u.includes('sens=depart')?6e4:6e5))return c.d;
  const {data:{session}}=await sb.auth.getSession();if(!session)throw new Error('connecte-toi');
  const r=await fetch(u,{headers:{Authorization:'Bearer '+session.access_token}}),d=await r.json();if(!r.ok||d.erreur)throw new Error(d.erreur||r.status);trajetRes[u]={t:now,d};return d};
const badge=e=>`<span class="lg" style="background:${esc(e.couleur||'#1c2541')};color:${esc(e.texte||'#fff')}">${esc(e.mode==='Bus'||e.mode==='RER'||e.mode==='Tramway'?e.mode.replace('Tramway','T')+' '+e.ligne:e.ligne)}</span>`;
const alertesHtml=d=>(d.alertes||[]).map(a=>`<div class="alerte">⚠️ ${esc(a)}</div>`).join('');
const etapesHtml=j=>j.etapes.map(e=>`<div class="row" style="padding:7px 0"><span class="time" style="width:100px">${esc(e.dep)}–${esc(e.arr)}</span><span class="t">${badge(e)}${voieHtml(e)}<div class="m">${esc(e.de)} → ${esc(e.a)}</div></span></div>`).join('')+`<p class="m" style="color:var(--mute);font-size:13px;margin:6px 0 0">Arrivée ${esc(j.arrivee.replace(':','h'))} · ${j.duree} min · ${j.corresp} correspondance${j.corresp>1?'s':''}</p>`;
const trajetForm=()=>{const t=trajetCfg();
  return `<div class="card" style="margin-bottom:16px"><h2>Mon itinéraire 🚆</h2><p class="m" style="color:var(--mute);margin:0 0 12px">Ta gare de départ et ton arrêt d'arrivée : l'accueil te dira à quelle heure partir pour ton premier cours, en temps réel.</p>
    <form class="f" data-f="trajet" style="grid-template-columns:1fr"><input name="de" placeholder="Départ (ex : nom de ta gare)" value="${esc(t?.de||'')}" required><input name="vers" placeholder="Arrivée (ex : arrêt de bus près de l'IUT)" value="${esc(t?.vers||'')}" required>
    <label style="display:flex;align-items:center;gap:10px">Arriver <input name="marge" type="number" min="0" max="60" value="${esc(t?.marge??10)}" style="width:84px"> min avant le cours</label>
    <button>Enregistrer</button></form>
    <p class="m" style="color:var(--mute);font-size:13px;margin:8px 0 0">🔐 Rangé dans ton espace privé Supabase, jamais dans le code public.</p></div>`};
const trajetCard=()=>{
  if(!trajetCfg())return `<a class="card hint" href="#moi" style="margin-bottom:16px">🚆 Configure ton itinéraire dans <b>Moi</b> pour savoir à quelle heure partir →</a>`;
  return `<div class="card" id="trajet" style="margin-bottom:16px"><div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap"><h2 style="margin:0;flex:1">Mon trajet</h2><div class="chips">${[['aller','Aller'],['retour','Retour'],['maintenant','Maintenant']].map(([k,l])=>`<button class="${modeTrajet()===k?'on':''}" data-trm="${k}">${l}</button>`).join('')}</div></div><div id="trajetbody"><p class="empty">Calcul du trajet…</p></div></div>`;
};

const ligneCompacte=j=>`<div>${j.etapes.map(e=>badge(e)+voieHtml(e)).join('')}<span class="m" style="color:var(--mute);font-size:13px">arrivée ${esc(j.arrivee.replace(':','h'))} · ${j.duree} min</span></div><details style="margin-top:6px"><summary class="m" style="color:var(--cy);cursor:pointer;font-size:14px">Voir les étapes</summary>${etapesHtml(j)}</details>`;
const listeDeparts=ts=>ts.map(j=>`<div class="row"><span class="time" style="width:64px">${esc(j.depart.replace(':','h'))}</span><span class="t">${j.etapes.map(e=>badge(e)+voieHtml(e)).join('')}<div class="m">arrivée ${esc(j.arrivee.replace(':','h'))} · ${j.duree} min</div></span></div>`).join('');
const loadTrajet=async()=>{
  const el=$('#trajetbody'),t=trajetCfg();if(!el||!t)return;
  const mode=modeTrajet(),n=new Date(),today=isoDay(n),nm=n.getHours()*60+n.getMinutes();
  try{
    if(mode==='aller'){
      const cb=cibleTrajet();if(!cb){el.innerHTML='<p class="empty">Aucun cours à venir cette semaine.</p>';return}
      const d=await fetchTrajet(urlTrajet('arrivee',cb.day,hm(toMin(cb.c.debut)-(+t.marge||10)))),j=d.trajets[0];
      const quand=cb.day===today?"aujourd'hui":cb.day===addD(today,1)?'demain':fmtD(cb.day);
      el.innerHTML=j?`<p class="m" style="color:var(--mute);margin:8px 0 0">Pour ${esc(cb.c.code||cb.c.titre)} à ${esc(cb.c.debut.replace(':','h'))} ${quand}</p><div class="pars">Pars à ${esc(j.depart.replace(':','h'))}</div>${ligneCompacte(j)}${alertesHtml(d)}`:`<p class="empty">Aucun trajet trouvé pour arriver à l'heure.</p>${alertesHtml(d)}`;
    }else if(mode==='retour'){
      const l=coursDu(today);
      if(!l.length){el.innerHTML='<p class="empty">Pas de cours aujourd\'hui : rien à rentrer 😄 Utilise « Maintenant » si besoin.</p>';return}
      const fin=toMin(l[l.length-1].fin),h=Math.max(nm,fin+5);     // 5 min pour sortir du bâtiment
      const d=await fetchTrajet(urlTrajet('depart',today,hm(h),true)),[j,...autres]=d.trajets;
      el.innerHTML=j?`<p class="m" style="color:var(--mute);margin:8px 0 0">${nm<fin?`Fin des cours à ${esc(l[l.length-1].fin.replace(':','h'))}`:'Les cours sont finis'} · retour vers ${esc(t.de)}</p><div class="pars">Départ ${esc(j.depart.replace(':','h'))}</div>${ligneCompacte(j)}${autres.length?`<p class="m" style="color:var(--mute);font-size:13px;margin:10px 0 0">Sinon : ${autres.map(a=>esc(a.depart.replace(':','h'))).join(' · ')}</p>`:''}${alertesHtml(d)}`:`<p class="empty">Aucun trajet retour trouvé.</p>${alertesHtml(d)}`;
    }else{
      const retour=modeAuto()==='retour',d=await fetchTrajet(urlTrajet('depart',today,hm(nm),retour));
      el.innerHTML=`<p class="m" style="color:var(--mute);margin:8px 0 4px">Départs maintenant depuis ${esc(retour?t.vers:t.de)}</p>`+(listeDeparts(d.trajets)||'<p class="empty">Aucun départ trouvé.</p>')+alertesHtml(d);
    }
  }catch(e){el.innerHTML=`<p class="ko" style="margin:8px 0 0">Trajet indisponible : ${esc(e.message||e)}</p>`}
};

const redrawTrajet=()=>{const c=$('#trajet');if(c){c.outerHTML=trajetCard();loadTrajet()}};
setInterval(()=>{if((location.hash||'#accueil')==='#accueil')loadTrajet()},120000);


/* ---------- Onglet Études = Devoirs + Révisions ---------- */
V.etudes=()=>`<div class="tabs seg">${Object.entries(SOUS_ETUDES).map(([k,l])=>`<button class="${etudesTab===k?'':'ghost'}" data-et="${k}">${l}</button>`).join('')}</div>${V[etudesTab]()}`;

/* ---------- Onglet Moi : profil et réglages ---------- */
V.moi=()=>{const p=profil();
  return `<h1>À propos de <b>moi</b></h1><p class="sub">Ton profil, ta connexion et tes réglages</p>
  <div class="card" style="margin-bottom:16px"><h2>Profil</h2><form class="f" data-f="profil"><input name="prenom" placeholder="Prénom" value="${esc(p.prenom)}"><input name="groupe" placeholder="Groupe (ex : GEA1-C)" value="${esc(p.groupe)}"><button>Enregistrer</button></form>
   <p class="m" style="color:var(--mute);font-size:13px;margin:0">Ton prénom et ton groupe s'affichent sur l'accueil.</p></div>
  ${icalCard()}${apparenceCard()}${annoncesCard()}<div style="margin-bottom:16px">${syncCard()}</div>
  ${securiteCard()}
  ${trajetForm()}
  ${notifCard().replace('style="margin-top:16px"','style="margin-bottom:16px"')}
  <div class="card"><h2>L'app</h2><p class="m" style="color:var(--mute);margin:0">App BUT GEA · v1.8 (sécurité renforcée) · conçue et développée par Youssouf, l'admin de l'app, avec l'aide de Claude.<br>Emploi du temps : ADE (lien iCal) · Transports : Île-de-France Mobilités (PRIM).</p></div>`;
};
/* ---------- Apparence : clair / sombre ---------- */
const themeChoix=()=>S.get('theme','auto');
const appliquerTheme=()=>{const c=themeChoix(),s=c==='sombre'||(c==='auto'&&typeof matchMedia!=='undefined'&&matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme=s?'dark':'light';
  const m=document.querySelector('meta[name=theme-color]');if(m)m.content=s?'#10152a':'#f4f0e6'};   // couleur de la barre du navigateur
try{matchMedia('(prefers-color-scheme: dark)').addEventListener('change',()=>{if(themeChoix()==='auto'){appliquerTheme();render()}})}catch(e){}
appliquerTheme();
const apparenceCard=()=>`<div class="card" style="margin-bottom:16px"><h2>Apparence</h2>
   <div class="chips" style="width:max-content;max-width:100%">${[['auto','Auto'],['clair','Clair'],['sombre','Sombre']].map(([k,l])=>`<button class="${themeChoix()===k?'on':''}" data-theme="${k}">${l}</button>`).join('')}</div>
   <p class="m" style="color:var(--mute);font-size:13px;margin:10px 0 0">« Auto » suit le réglage de ton téléphone ou de ton PC. Ce choix est gardé sur cet appareil.</p></div>`;

/* ---------- Mon emploi du temps : le lien iCal (ADE) ---------- */
const icalCard=()=>{const u=S.get('ical',''),n=Object.values(S.get('edtf',{})).reduce((a,w)=>a+(w.cours||[]).length,0),maj=S.get('edtMaj','');
  return `<div class="card" style="margin-bottom:16px"><h2>Mon emploi du temps 📅</h2>
   <p class="m" style="color:var(--mute);margin:0 0 12px">Colle le lien d'export <b>iCal</b> de ton emploi du temps ADE (un lien qui commence par https:// ou webcal://). L'app l'utilise pour afficher tes cours et t'envoyer les rappels.</p>
   <form class="f" data-f="ical" style="grid-template-columns:1fr"><input name="url" type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://…" value="${esc(u)}" required><button>${u?'Mettre à jour le lien':'Enregistrer'}</button></form>
   ${u?`<div class="row"><span class="t">${loading?'Chargement…':n+' cours chargés'}<div class="m">${maj?'mis à jour '+quand(maj):'pas encore chargé'}</div>${edtErr?`<div class="m" style="color:var(--bad);margin-top:4px">⚠️ ${esc(edtErr)}</div>`:''}</span><button class="ghost" data-sync style="min-height:36px;padding:0 12px" aria-label="Recharger">↻</button><button class="ghost" data-unical style="min-height:36px;padding:0 12px;font-size:14px">Retirer</button></div>`:''}
   <p class="m" style="color:var(--mute);font-size:13px;margin:8px 0 0">🔐 Ce lien est personnel : il est rangé dans ton espace privé et seul toi le vois. Ne le partage pas.</p></div>`};

/* ---------- Fiche d'un cours ---------- */
let sheetC=null;
const openCours=(day,i)=>{
  const c=coursDu(day)[i];if(!c)return;sheetC={...c,date:day};
  const code=normMod(c.code||c.titre),dv=S.get('devoirs',[]).filter(x=>!x.done&&code&&normMod(x.module)===code&&daysTo(x.date)>=0);
  const avgM=code?modAvg(code):null,mod=MODS.find(x=>x[0]===code);
  $('#sheetc').style.setProperty('--c',colorOf(c.code||c.titre));
  $('#sheetc').innerHTML=`<div style="display:flex;justify-content:space-between;align-items:center"><span class="tag" style="background:transparent;border:1px solid var(--c);color:var(--c)">${esc(c.type||'Cours')}</span><button class="x" data-close aria-label="Fermer">×</button></div>
   <h3>${esc(c.titre)}</h3>${mod?`<p class="m" style="color:var(--mute);margin:0">${esc(mod[2])}</p>`:''}
   <dl class="res" style="font-size:15px;margin-top:14px"><dt>Quand</dt><dd>${fmtD(day)} · ${esc(c.debut)} → ${esc(c.fin)} (${duree(toMin(c.fin)-toMin(c.debut))})</dd>${seanceTxt(c)?`<dt>Séance</dt><dd>${esc(seanceTxt(c))}</dd>`:''}${c.salle?`<dt>Salle</dt><dd>${esc(c.salle)}</dd>`:''}${c.prof?`<dt>Prof</dt><dd>${esc(c.prof)}</dd>`:''}${avgM!==null?`<dt>Ta moyenne</dt><dd class="${avgM>=10?'ok':'ko'}">${fx(avgM)} /20</dd>`:''}</dl>
   ${infosDu(day).filter(x=>!x.debut||x.debut===c.debut).map(i=>infoHtml(i,false)).join('')}
   ${dv.length?`<h2 style="margin:16px 0 4px;font-size:15px">À rendre dans cette matière</h2>`+dv.map(x=>`<div class="row"><span class="t">${esc(x.titre)}<div class="m">${fmtD(x.date)}</div></span><span class="tag ${x.type==='DS'?'ds':''}">J-${daysTo(x.date)}</span></div>`).join(''):''}
   <div class="acts"><button data-adddev>📌 Ajouter un devoir</button>${mod?'<button class="ghost" data-addnote>📝 Ajouter une note</button>':'<button class="ghost" data-close>Fermer</button>'}</div>`;
  $('#sheet').classList.add('on');
};
/* ---------- Emploi du temps façon Pronote ---------- */
const toMin=h=>{const [a,b]=String(h).split(':');return a*60+ +b};
const addD=(iso,n)=>{const d=new Date(iso+'T12:00');d.setDate(d.getDate()+n);return isoDay(d)};
const mondayOf=iso=>addD(iso,-((new Date(iso+'T12:00').getDay()+6)%7));
const COLS=['#1f3a6e','#1f7a4d','#b5832a','#a8323b','#6b4c9a','#2b7a8c','#c0622f','#4f6b2d','#8a3f6e','#3d5a80']; // tons « encre » lisibles sur fond clair
const COLS_SOMBRE=['#8fb0ec','#5fcf95','#e2bd66','#ff8a8f','#b59cf0','#5fc6d8','#f2a06b','#a6cf6a','#e58fc4','#8ea6c8']; // mêmes teintes, plus claires
const sombre=()=>document.documentElement.dataset.theme==='dark';
const colorOf=k=>{let h=0;for(const ch of String(k))h=(h*31+ch.charCodeAt(0))>>>0;const P=sombre()?COLS_SOMBRE:COLS;return P[h%P.length]};
const T0=8*60,T1=18*60+30,K=1.15; // la grille va de 8h à 18h30, 1,15 px par minute
// Tous les cours d'une date : ceux de l'EDT (iCal) + ceux ajoutés à la main (répétés chaque semaine)
const coursDu=iso=>{
  const fm=Object.values(S.get('edtf',{})).flatMap(w=>w.cours||[]).filter(c=>c.date===iso);
  const dj=new Date(iso+'T12:00').getDay();
  const man=S.get('edt',[]).filter(c=>+c.jour===dj).map(c=>({...c,titre:c.module,code:c.module}));
  const l=[...fm,...man].sort((a,b)=>toMin(a.debut)-toMin(b.debut));
  // Si deux cours se chevauchent, on les met côte à côte (des "couloirs")
  let grp=[],end=0;const close=()=>{const n=Math.max(1,...grp.map(c=>c._l+1));grp.forEach(c=>c._n=n);grp=[]};
  for(const c of l){if(toMin(c.debut)>=end)close();const used=grp.filter(g=>toMin(g.fin)>toMin(c.debut)).map(g=>g._l);let k=0;while(used.includes(k))k++;c._l=k;grp.push(c);end=Math.max(end,toMin(c.fin))}
  close();return l;
};
let edtDay='',edtMode=(typeof innerWidth!=='undefined'&&innerWidth>=900)?'semaine':'jour';
const firstDay=()=>{let d=isoDay(new Date()),w=new Date(d+'T12:00').getDay();return w===6?addD(d,2):w===0?addD(d,1):d};
// Toute l'année arrive d'un coup : on ne charge que si rien n'est encore là (une seule tentative)
const ensureWeek=()=>{if(!ensureWeek.fait&&S.get('ical','')&&!Object.keys(S.get('edtf',{})).length&&!loading){ensureWeek.fait=true;loadEdt()}};
const timeline=(days,compact)=>{
  const hours=[];for(let h=8;h<=18;h++)hours.push(h);
  const now=new Date(),nIso=isoDay(now),nMin=now.getHours()*60+now.getMinutes(),H=(T1-T0)*K;
  const cols=`grid-template-columns:40px repeat(${days.length},minmax(0,1fr))`;
  return `${days.length>1?`<div class="tl tl-head" style="${cols}"><span></span>${days.map(d=>`<span class="${d===nIso?'ok':''}">${new Date(d+'T12:00').toLocaleDateString('fr-FR',{weekday:'short',day:'numeric'})}</span>`).join('')}</div>`:''}
  <div class="tl" style="${cols}"><div class="tl-h" style="height:${H}px">${hours.map(h=>`<span style="top:${(h*60-T0)*K}px">${h}h</span>`).join('')}</div>
  ${days.map(d=>{const cs=coursDu(d);return `<div class="tl-d" style="height:${H}px">${hours.map(h=>`<i style="top:${(h*60-T0)*K}px"></i>`).join('')}
   ${cs.map((c,ci)=>{const a=Math.max(T0,toMin(c.debut)),b=Math.min(T1,toMin(c.fin)),col=colorOf(c.code||c.titre),long=b-a>=75;
     const inf=infosDu(d).some(x=>x.debut===c.debut);
     return `<div class="blk${inf?' inf':''}" data-cday="${d}" data-ci="${ci}" style="top:${(a-T0)*K}px;height:${(b-a)*K-3}px;left:${c._l/c._n*100}%;width:calc(${100/c._n}% - 4px);--c:${col}">${c.type&&!compact?`<em>${esc(c.type)}</em>`:''}<b>${esc(compact?(c.code||c.titre):c.titre)}</b><small>${esc(c.debut)}–${esc(c.fin)}${c.seances>1&&!compact?` · ${c.seance}/${c.seances}`:''}</small>${c.salle&&(long||!compact)?`<small>${esc(c.salle)}</small>`:''}${c.prof&&long&&!compact?`<small>${esc(c.prof)}</small>`:''}</div>`}).join('')}
   ${d===nIso&&nMin>T0&&nMin<T1?`<div class="now" style="top:${(nMin-T0)*K}px"></div>`:''}
   ${!cs.length&&!compact?'<p class="empty" style="position:absolute;top:40%;width:100%;text-align:center">Pas de cours 🎉</p>':''}</div>`}).join('')}</div>`;
};
V.edt=()=>{
  if(!edtDay)edtDay=firstDay();
  const edt=S.get('edt',[]),all=S.get('edtf',{}),mon=mondayOf(edtDay),week=[0,1,2,3,4].map(i=>addD(mon,i));
  const wk=Object.values(all).find(w=>w.lundi===mon),nIso=isoDay(new Date());
  const last=Object.values(all).map(w=>w.maj).sort().pop();
  const titre=new Date(mon+'T12:00').toLocaleDateString('fr-FR',{day:'numeric',month:'long'});
  return `<h1>Emploi du <b>temps</b></h1><p class="sub">${esc(profil().groupe||'Mon EDT')} · semaine du ${titre}${wk?` (S${esc(wk.semaine)})`:''}</p>
  <div class="tabs edtbar" style="align-items:center"><button class="${edtMode==='jour'?'':'ghost'}" data-mode="jour">Jour</button><button class="${edtMode==='semaine'?'':'ghost'}" data-mode="semaine">Semaine</button><span style="flex:1"></span><button class="ghost" data-today>Aujourd'hui</button><button class="ghost" data-sync>${loading?'…':'↻'}</button></div>
  <div class="strip"><button class="ghost arr" data-shift="-7" aria-label="Semaine précédente">‹</button>
   ${week.map(d=>{const dt=new Date(d+'T12:00');return `<button class="dy ${d===edtDay&&edtMode==='jour'?'on':''} ${d===nIso?'today':''}" data-day="${d}">${dt.toLocaleDateString('fr-FR',{weekday:'short'}).replace('.','')}<b>${dt.getDate()}</b>${coursDu(d).length?'<i></i>':''}</button>`}).join('')}
   <button class="ghost arr" data-shift="7" aria-label="Semaine suivante">›</button></div>
  <div class="card tl-card" id="tlcard">${edtMode==='jour'?`<h2 style="margin:0 0 12px">${new Date(edtDay+'T12:00').toLocaleDateString('fr-FR',{weekday:'long',day:'numeric',month:'long'})}</h2>`+infosDu(edtDay).map(i=>infoHtml(i,false)).join('')+timeline([edtDay],false):week.flatMap(infosDu).map(i=>infoHtml(i,true)).join('')+timeline(week,innerWidth<700)}
   ${!S.get('ical','')?'<p class="m" style="color:var(--mute);font-size:13px;margin:10px 0 0">📅 Ajoute le lien iCal de ton emploi du temps dans <a href="#moi" style="color:var(--cy)">Moi</a> pour voir tes cours.</p>':!wk&&!loading?'<p class="m" style="color:var(--mute);font-size:13px;margin:10px 0 0">Aucun cours cette semaine (vacances ?).</p>':''}</div>
  <p class="m" style="color:var(--mute);font-size:13px;margin:10px 0 18px">${edtMode==='jour'?'Glisse à gauche ou à droite pour changer de jour. ':''}${last?'EDT mis à jour '+new Date(last).toLocaleString('fr-FR',{dateStyle:'short',timeStyle:'short'}):''}</p>
  <details class="card"><summary style="cursor:pointer">Cours ajoutés à la main</summary><div style="margin-top:14px"><form class="f" data-f="edt">
   <select name="jour">${[1,2,3,4,5,6].map(j=>`<option value="${j}">${JOURS[j]}</option>`).join('')}</select>
   <input name="debut" type="time" value="08:30" required><input name="fin" type="time" value="10:00" required>
   <input name="module" placeholder="Matière (ex : Comptabilité)" required><input name="salle" placeholder="Salle">
   <select name="type"><option>CM</option><option>TD</option><option>TP</option><option>SAÉ</option></select>
   <button>Ajouter</button></form>
  ${edt.map(c=>`<div class="row"><span class="time">${JOURS[c.jour].slice(0,3)} ${esc(c.debut)}</span><span class="t">${esc(c.module)}<div class="m">${esc(c.salle)}</div></span><span class="tag cy">${esc(c.type)}</span><button class="x" data-del="edt" data-id="${esc(c.id)}" aria-label="Supprimer">×</button></div>`).join('')||'<p class="empty">Aucun cours ajouté à la main.</p>'}</div></details>`;
};
V.devoirs=()=>{
  const dv=S.get('devoirs',[]).slice().sort((a,b)=>(a.done-b.done)||a.date.localeCompare(b.date));
  return `<h1>Devoirs & <b>DS</b></h1><p class="sub">Triés par urgence</p>
  <div class="card">${(()=>{const v=valeurs('devoirs');return `${enEdition('devoirs')?'<p class="m" style="color:var(--warn);margin:0 0 10px">✎ Modification en cours</p>':''}<form class="f" data-f="devoirs">
   <input name="titre" placeholder="Intitulé (ex : Dossier SAÉ 12)" value="${esc(v.titre||'')}" required><input name="module" placeholder="Matière (ex : Comptabilité)" value="${esc(v.module||'')}" required>
   <select name="type">${['Devoir','DS','Projet'].map(t=>`<option ${sel(t,v.type)}>${t}</option>`).join('')}</select>
   <input name="date" type="date" value="${esc(v.date||'')}" required>${boutonsForm('devoirs')}</form>`})()}
   ${dv.map(x=>{const j=daysTo(x.date);return `<div class="row ${x.done?'done':''}"><input type="checkbox" data-tog="${esc(x.id)}" ${x.done?'checked':''} aria-label="Fait"><span class="t">${esc(x.titre)}<div class="m">${esc(x.module)} · ${fmtD(x.date)} · <b style="color:${x.type==='DS'?'var(--bad)':'var(--cy)'};font-weight:600">${esc(x.type)}</b></div></span><span class="tag ${!x.done&&j<=2?'ds':'cy'}">${j<0?'passé':'J-'+j}</span>${btnEdit('devoirs',x.id)}<button class="x" data-del="devoirs" data-id="${esc(x.id)}" aria-label="Supprimer">×</button></div>`}).join('')||'<p class="empty">Rien pour l\'instant.</p>'}</div>`;
};
let notesTab='notes';
V.notes=()=>{
  const tabs=`<div class="tabs"><button class="${notesTab==='notes'?'':'ghost'}" data-nt="notes">Notes</button><button class="${notesTab==='evo'?'':'ghost'}" data-nt="evo">Évolution</button><button class="${notesTab==='abs'?'':'ghost'}" data-nt="abs">Absences</button></div>`;
  if(notesTab==='evo')return `<h1>Mon <b>évolution</b></h1><p class="sub">Ta moyenne au fil des notes, et ton objectif</p>${tabs}${evoView()}`;
  if(notesTab==='abs')return `<h1>Absences & <b>retards</b></h1><p class="sub">Garde un œil sur ton assiduité</p>${tabs}${absView()}`;
  const notes=notesList(),noted=MODS.filter(([c])=>modAvg(c)!==null),orph=notes.filter(n=>!n.mod);
  const modOpts=MODS.map(([c,k,l])=>`<option value="${c}">${esc(nomComplet(k,l))}</option>`).join(''),v=valeurs('notes');
  const modOptsV=MODS.map(([c,k,l])=>`<option value="${c}" ${sel(c,v.mod)}>${esc(nomComplet(k,l))}</option>`).join('');
  return `<h1>Notes & <b>moyennes</b></h1><p class="sub">Coefficients provisoires (toutes les matières à 1) en attendant le tableau officiel · seules les matières déjà notées comptent</p>${tabs}
  <div class="card" style="margin-bottom:16px"><h2>${enEdition('notes')?'✎ Modifier la note':'Ajouter une note'}</h2><form class="f" data-f="notes">
   <select name="mod" style="grid-column:1/-1">${modOptsV}</select>
   <input name="eval" placeholder="Évaluation (DS 1, TP 3…)" value="${esc(v.eval||'')}" required>
   <input name="note" type="number" step="0.01" min="0" max="20" placeholder="Note /20" value="${esc(v.note??'')}" required>
   <input name="poids" type="number" step="0.25" min="0.25" value="${esc(v.poids||1)}" title="Poids de cette éval dans la matière">
   ${boutonsForm('notes')}</form>
   <p class="m" style="color:var(--mute);font-size:13px;margin:0">Le poids sert si une éval compte plus qu'une autre dans la même matière (ex : DS = 2, TP = 1). Sinon, laisse 1.</p></div>
  <div class="grid">${Object.entries(UES).map(([u,l])=>{const r=ueAvg(u),m=r.m,tot=MODS.reduce((a,x)=>a+(x[3][u]||0),0);
   return `<div class="card"><h2>${l}</h2><div class="big ${m!==null&&m<10?'ko':''}" style="font-size:40px">${fx(m)}<small> /20</small></div><div class="bar"><i style="width:${m===null?0:m*5}%;background:${m!==null&&m<10?'var(--bad)':'var(--acc)'}"></i></div>
   <p class="m" style="color:var(--mute);font-size:13px;margin:8px 0 6px">Basée sur ${r.c} / ${tot} de coefficients</p>
   ${MODS.filter(x=>x[3][u]).sort((a,b)=>b[3][u]-a[3][u]).map(([c,k,lab,co])=>{const a=modAvg(c);return `<div class="row" style="padding:7px 0"><span class="t" style="font-size:14px">${k}${lab!==k?` <span style="color:var(--mute)">${esc(lab)}</span>`:''}</span><span class="tag cy">×${co[u]}</span><b style="font-family:var(--mono);min-width:44px;text-align:right" class="${a===null?'':a>=10?'ok':'ko'}">${a===null?'—':fx(a)}</b></div>`}).join('')}</div>`}).join('')}</div>
  <div class="card" style="margin-top:16px"><h2>Mes notes par matière</h2>${noted.map(([c,k,lab])=>`<h2 style="margin:16px 0 4px;font-size:15px">${esc(nomComplet(k,lab))} <span class="ok">${fx(modAvg(c))}</span></h2>`+notes.filter(n=>n.mod===c).map(n=>`<div class="row"><span class="t">${esc(n.eval)}<div class="m">poids ${esc(n.poids)}</div></span><b style="font-family:var(--mono)">${esc(n.note)}</b>${btnEdit('notes',n.id)}<button class="x" data-del="notes" data-id="${esc(n.id)}" aria-label="Supprimer">×</button></div>`).join('')).join('')||'<p class="empty">Aucune note pour l\'instant.</p>'}
   ${orph.length?`<h2 style="margin:16px 0 4px;font-size:15px;color:var(--warn)">Notes à reclasser</h2><p class="m" style="color:var(--mute);font-size:13px;margin:0">Matière non reconnue : supprime-les et ajoute-les à nouveau avec la bonne matière.</p>`+orph.map(n=>`<div class="row"><span class="t">${esc(n.module)}</span><b style="font-family:var(--mono)">${esc(n.note)}</b><button class="x" data-del="notes" data-id="${esc(n.id)}" aria-label="Supprimer">×</button></div>`).join(''):''}</div>
  <div class="card" style="margin-top:16px"><h2>Simulateur</h2><p class="m" style="color:var(--mute);margin:0 0 12px">Quelle note il te faut à ta prochaine éval pour atteindre ton objectif de moyenne ?</p>
   <form class="f" data-f="sim"><select name="mod" style="grid-column:1/-1">${modOpts}</select><select name="ue">${Object.entries(UES).map(([k,v])=>`<option value="${k}">${v}</option>`).join('')}</select><input name="poids" type="number" step="0.25" min="0.25" value="1" title="Poids de l'éval dans la matière"><input name="obj" type="number" step="0.5" min="0" max="20" value="10" placeholder="Objectif"><button>Calculer</button></form><div id="simres"></div></div>`;
};

/* ---------- Absences ---------- */
const absStats=()=>{const l=S.get('abs',[]),A=l.filter(a=>a.type==='Absence');
  return {l,heures:A.reduce((s,a)=>s+ +a.duree,0),nj:A.filter(a=>!a.justif).reduce((s,a)=>s+ +a.duree,0),ret:l.filter(a=>a.type==='Retard').length}};
const fh=n=>(Math.round(n*10)/10).toString().replace('.',',')+' h';
const absView=()=>{
  const {l,heures,nj,ret}=absStats(),seuil=+S.get('absSeuil',0);
  const mods=[...new Set(l.map(a=>a.module))].map(m=>({m,h:l.filter(a=>a.module===m&&a.type==='Absence').reduce((s,a)=>s+ +a.duree,0),r:l.filter(a=>a.module===m&&a.type==='Retard').length})).sort((a,b)=>b.h-a.h);
  const maxH=Math.max(1,...mods.map(x=>x.h));
  return `${seuil&&nj>=seuil?`<div class="card" style="border-color:var(--bad);margin-bottom:16px"><b class="ko">⚠ Seuil atteint :</b> ${fh(nj)} d'absences non justifiées (ton seuil : ${fh(seuil)}). Pense à envoyer tes justificatifs.</div>`:''}
  <div class="grid" style="margin-bottom:16px">
   <div class="card"><h2>Non justifiées</h2><div class="big ${nj?'ko':''}">${fh(nj).replace(' h','')}<small> h</small></div></div>
   <div class="card"><h2>Total absences</h2><div class="big" style="color:var(--cy)">${fh(heures).replace(' h','')}<small> h</small></div><p class="m" style="color:var(--mute);margin:8px 0 0">${ret} retard${ret>1?'s':''}</p></div>
  </div>
  <div class="card" style="margin-bottom:16px"><h2>Signaler</h2><form class="f" data-f="abs">
   <input name="date" type="date" value="${isoDay(new Date())}" required><input name="module" placeholder="Matière (ex : Comptabilité)" required>
   <select name="type"><option>Absence</option><option>Retard</option></select>
   <input name="duree" type="number" step="0.25" min="0" value="1.5" placeholder="Durée (h)" required>
   <label style="display:flex;align-items:center;gap:10px;min-height:44px"><input type="checkbox" name="justif"> Justifiée</label>
   <button>Ajouter</button></form>
   ${l.slice().sort((a,b)=>b.date.localeCompare(a.date)).map(a=>`<div class="row"><span class="t">${esc(a.module)}<div class="m">${fmtD(a.date)} · ${esc(a.type)} · ${fh(+a.duree)}</div></span><button class="ghost" data-just="${esc(a.id)}" style="min-height:36px;padding:0 10px;font-size:14px;color:${a.justif?'var(--acc)':'var(--bad)'}">${a.justif?'Justifiée':'Non justifiée'}</button><button class="x" data-del="abs" data-id="${esc(a.id)}" aria-label="Supprimer">×</button></div>`).join('')||'<p class="empty">Aucune absence. Parfait 👌</p>'}</div>
  <div class="grid"><div class="card"><h2>Par module</h2>${mods.map(x=>`<div style="margin:10px 0"><div style="display:flex;justify-content:space-between"><span>${esc(x.m)}</span><b style="font-family:var(--mono)">${fh(x.h)}${x.r?` · ${x.r} ret.`:''}</b></div><div class="bar"><i style="width:${x.h/maxH*100}%;background:var(--cy)"></i></div></div>`).join('')||'<p class="empty">Rien à afficher.</p>'}</div>
  <div class="card"><h2>Seuil d'alerte</h2><p class="m" style="color:var(--mute);margin:0 0 12px">Mets ici la limite d'heures non justifiées indiquée dans ton règlement des études. L'app t'alertera quand tu l'atteins.</p><form class="f" data-f="seuil" style="grid-template-columns:1fr auto"><input name="s" type="number" step="0.5" min="0" value="${seuil||''}" placeholder="ex : 10"><button>Enregistrer</button></form></div></div>`;
};

/* ---------- Flashcards : répétition espacée (boîtes de Leitner) ---------- */
let revTab='pdf',fcMod='',fcBack=false,fcAll=false;
const BOX_DAYS=[0,1,2,4,8,16]; // boîte 1 → revoir demain, boîte 5 → dans 16 jours
const addDays=n=>{const d=new Date();d.setDate(d.getDate()+n);return isoDay(d)};
const fcDeck=()=>{const t=isoDay(new Date());return S.get('cards',[]).filter(c=>(!fcMod||c.module===fcMod)&&(fcAll||(c.due||'')<=t)).sort((a,b)=>fcAll?(a.last||0)-(b.last||0):(a.due||'').localeCompare(b.due||'')||(a.last||0)-(b.last||0))};
const dueCount=()=>{const t=isoDay(new Date());return S.get('cards',[]).filter(c=>(c.due||'')<=t).length};
V.revisions=()=>{
  const cards=S.get('cards',[]),mods=[...new Set(cards.map(c=>c.module))];
  const deck=fcDeck(),cur=deck[0],mast=cards.filter(c=>(c.box||1)>=5).length;
  const next=cards.filter(c=>!fcMod||c.module===fcMod).map(c=>c.due||'').sort()[0];
  const dots=b=>`<span style="font-family:var(--mono);color:var(--acc);letter-spacing:2px" title="Niveau ${b}/5">${'●'.repeat(b)}<span style="color:var(--line)">${'●'.repeat(5-b)}</span></span>`;
  const rtabs=`<div class="tabs"><button class="${revTab==='pdf'?'':'ghost'}" data-rt="pdf">Guides</button><button class="${revTab==='fc'?'':'ghost'}" data-rt="fc">Cartes${dueCount()?` (${dueCount()})`:''}</button><button class="${revTab==='quiz'?'':'ghost'}" data-rt="quiz">Quiz</button><button class="${revTab==='prof'?'':'ghost'}" data-rt="prof">Prof IA</button><button class="${revTab==='timer'?'':'ghost'}" data-rt="timer">Minuteur${pomo()?' ●':''}</button></div>`;
  if(revTab==='quiz')return `<h1><b>Révisions</b></h1><p class="sub">Tes guides, tes flashcards, tes quiz et ton minuteur</p>${quizRun?'':rtabs}${quizView()}`;
  if(revTab==='prof')return `<h1><b>Révisions</b></h1><p class="sub">Pose tes questions, le prof IA t'explique</p>${rtabs}${profView()}`;
  if(revTab==='timer')return `<h1><b>Révisions</b></h1><p class="sub">Tes guides, tes flashcards et ton minuteur</p>${rtabs}${pomoView()}`;
  return `<h1><b>Révisions</b></h1><p class="sub">Tes guides, tes flashcards et ton minuteur</p>
  ${rtabs}
  ${revTab==='pdf'?`<div class="chips" style="margin-bottom:14px"><button class="${guideVue==='moi'?'on':''}" data-gv="moi">📄 Mes guides</button><button class="${guideVue==='classe'?'on':''}" data-gv="classe">📚 Bibliothèque de la classe</button></div>`+(guideVue==='classe'?biblioView():`<div class="card"><form class="f" data-f="pdf"><input name="module" placeholder="Matière (ex : Comptabilité)" required><input name="file" type="file" accept="application/pdf" required><button>Déposer</button></form><div id="pdflist"><p class="empty">Chargement…</p></div></div>`)
  :`<div class="grid"><div class="card"><h2>${fcAll?'Révision libre':'À réviser aujourd\'hui'}</h2>
   <div style="display:flex;gap:8px;margin-bottom:12px"><select data-fm><option value="">Tous les modules</option>${mods.map(m=>`<option ${m===fcMod?'selected':''}>${esc(m)}</option>`).join('')}</select>${fcAll?'<button class="ghost" data-fcall>Mode normal</button>':''}</div>
   ${cur?`<p class="m" style="color:var(--mute);margin:0 0 8px;display:flex;justify-content:space-between"><span>${esc(cur.module)} · reste ${deck.length}</span>${dots(cur.box||1)}</p>
    <div class="flash ${fcBack?'back':''}" data-flip>${esc(fcBack?cur.r:cur.q)}</div>
    ${fcBack?`<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px"><button data-grade="0" style="background:var(--bad)">Raté</button><button data-grade="1" style="background:var(--warn)">Moyen</button><button data-grade="2">Facile</button></div>`
    :'<p class="m" style="color:var(--mute);text-align:center;margin:0">Réfléchis, puis touche la carte pour voir la réponse</p>'}`
   :`<div class="flash" style="cursor:default">Rien à réviser aujourd'hui 🎉${next?`<br><small style="color:var(--mute);font-size:14px">Prochaine carte : ${fmtD(next)}</small>`:''}</div>${cards.length?'<button class="ghost" data-fcall style="width:100%">Réviser quand même</button>':''}`}
   <p class="m" style="color:var(--mute);font-size:13px;margin:14px 0 0">${cards.length} carte${cards.length>1?'s':''} · ${mast} maîtrisée${mast>1?'s':''}. Raté → la carte revient tout de suite. Facile → elle monte d'un niveau et revient plus tard (1, 2, 4, 8 puis 16 jours).</p></div>
   <div class="card"><h2>Nouvelle carte</h2><form class="f" data-f="cards" style="grid-template-columns:1fr"><input name="module" placeholder="Matière" value="${esc(fcMod)}" required><textarea name="q" rows="2" placeholder="Question" required></textarea><textarea name="r" rows="2" placeholder="Réponse" required></textarea><button>Ajouter la carte</button></form>
   ${cards.slice(-6).reverse().map(c=>`<div class="row"><span class="t">${esc(c.q)}<div class="m">${esc(c.module)}</div></span>${dots(c.box||1)}<button class="x" data-del="cards" data-id="${esc(c.id)}" aria-label="Supprimer">×</button></div>`).join('')}</div></div>`}`;
};
const gradeCard=g=>{
  const cur=fcDeck()[0];if(!cur)return;
  S.set('cards',S.get('cards',[]).map(c=>{if(c.id!==cur.id)return c;
    const box=g===0?1:g===1?(c.box||1):Math.min(5,(c.box||1)+1);
    return {...c,box,due:g===0?isoDay(new Date()):addDays(BOX_DAYS[box]),last:Date.now()}}));
  fcBack=false;render();
};

/* ---------- Minuteur de révision (Pomodoro) ---------- */
const POMO_PRESETS=[[25,5],[50,10],[15,3]];
const RING=2*Math.PI*96;                         // circonférence de l'anneau (rayon 96)
let audioCtx=null;
const bip=()=>{try{if(!audioCtx)return;const o=audioCtx.createOscillator(),g=audioCtx.createGain();o.frequency.value=880;o.connect(g);g.connect(audioCtx.destination);
  g.gain.setValueAtTime(.25,audioCtx.currentTime);g.gain.exponentialRampToValueAtTime(.001,audioCtx.currentTime+.9);o.start();o.stop(audioCtx.currentTime+.9)}catch(e){}};
const pomoCfg=()=>({travail:25,pause:5,mod:'',...S.get('pomoCfg',{})});
const pomo=()=>S.get('pomo',null);              // {phase, fin, total, pauseReste} : on garde l'HEURE DE FIN, pas un compteur
const fmtMS=ms=>{const s=Math.max(0,Math.ceil(ms/1000));return `${pad(Math.floor(s/60))}:${pad(s%60)}`};
const sessions=()=>S.get('sessions',[]);
const enRevision=()=>(location.hash==='#etudes'&&etudesTab==='revisions')||location.hash==='#revisions';
const logSession=min=>{if(min>=1)S.set('sessions',[...sessions(),{id:uid(),date:isoDay(new Date()),mod:pomoCfg().mod||'Autre',min}])};
const pomoTick=()=>{
  const p=pomo();if(!p||p.pauseReste!=null)return;
  if(Date.now()>=p.fin){                         // une phase vient de se terminer
    const c=pomoCfg();
    if(p.phase==='travail'){logSession(Math.round(p.total/60000));S.raw('pomo',{phase:'pause',fin:Date.now()+c.pause*60000,total:c.pause*60000});bip();toast(`Bien joué ! Pause de ${c.pause} min ☕`)}
    else{S.raw('pomo',null);bip();toast('Pause terminée, on s\'y remet ? 💪')}
    if(enRevision()&&revTab==='timer')render();return;
  }
  const el=$('#pomotime');if(el){el.textContent=fmtMS(p.fin-Date.now());const r=$('#pomoring');if(r)r.style.strokeDashoffset=String(RING*((p.fin-Date.now())/p.total))}
};
setInterval(pomoTick,1000);
const pomoView=()=>{
  const p=pomo(),c=pomoCfg(),pause=p&&p.pauseReste!=null;
  const total=p?p.total:c.travail*60000,reste=p?(pause?p.pauseReste:p.fin-Date.now()):total;
  const couleur=p&&p.phase==='pause'?'var(--cy)':'var(--acc)';
  const lundi=mondayOf(isoDay(new Date())),sem=sessions().filter(x=>x.date>=lundi),auj=sem.filter(x=>x.date===isoDay(new Date()));
  const parMod=Object.entries(sem.reduce((o,x)=>(o[x.mod]=(o[x.mod]||0)+x.min,o),{})).sort((a,b)=>b[1]-a[1]),max=Math.max(1,...parMod.map(x=>x[1]));
  const nomMod=c=>{const m=MODS.find(x=>x[0]===c);return m?nomComplet(m[1],m[2]):c};
  return `<div class="grid"><div class="card" style="text-align:center">
   <svg viewBox="0 0 220 220" width="220" height="220" style="max-width:100%"><circle cx="110" cy="110" r="96" fill="none" stroke="var(--line)" stroke-width="12"/>
    <circle id="pomoring" cx="110" cy="110" r="96" fill="none" stroke="${couleur}" stroke-width="12" stroke-linecap="round" transform="rotate(-90 110 110)" stroke-dasharray="${RING}" style="stroke-dashoffset:${RING*(reste/total)};transition:stroke-dashoffset 1s linear"/>
    <text id="pomotime" x="110" y="112" text-anchor="middle" font-family="Fraunces,Georgia,serif" font-size="46" font-weight="600" fill="var(--ink)">${fmtMS(reste)}</text>
    <text x="110" y="146" text-anchor="middle" font-size="14" fill="${couleur}">${p?(p.phase==='travail'?(pause?'En pause':'Concentration'):'Pause ☕'):'Prêt ?'}</text></svg>
   ${p?`<p class="m" style="color:var(--mute);margin:6px 0 12px">${esc(nomMod(c.mod||'Autre'))}</p><div style="display:flex;gap:8px;justify-content:center">${pause?'<button data-pomo="resume">Reprendre</button>':'<button class="ghost" data-pomo="pause">Pause</button>'}<button class="ghost" data-pomo="stop">Arrêter</button></div>`
   :`<select data-pmod style="margin:10px 0">${[['','Choisis la matière…'],...MODS.map(([k,n,l])=>[k,nomComplet(n,l)]),['Autre','Autre']].map(([k,l])=>`<option value="${k}" ${sel(k,c.mod)}>${esc(l)}</option>`).join('')}</select>
    <div class="chips" style="justify-content:center;margin-bottom:12px">${POMO_PRESETS.map(([t,ps])=>`<button class="${c.travail===t&&c.pause===ps?'on':''}" data-preset="${t}-${ps}">${t} / ${ps} min</button>`).join('')}</div>
    <button data-pomo="start" style="width:100%">▶ Démarrer</button>`}
   <p class="m" style="color:var(--mute);font-size:13px;margin:12px 0 0">Travail concentré, puis pause courte : c'est la méthode Pomodoro. Le temps est compté même si tu changes d'onglet.</p></div>
  <div class="card"><h2>Mon temps de révision</h2>
   <div class="tiles" style="margin-bottom:12px"><div class="tile"><span>Aujourd'hui</span><b>${duree(auj.reduce((a,x)=>a+x.min,0))}</b></div><div class="tile"><span>Cette semaine</span><b style="color:var(--acc)">${duree(sem.reduce((a,x)=>a+x.min,0))}</b></div><div class="tile"><span>Sessions</span><b>${sem.length}</b></div></div>
   ${parMod.map(([m,min])=>`<div style="margin:10px 0"><div style="display:flex;justify-content:space-between;gap:8px"><span style="font-size:14px">${esc(nomMod(m))}</span><b style="font-family:var(--mono);white-space:nowrap">${duree(min)}</b></div><div class="bar"><i style="width:${min/max*100}%;background:${colorOf(m)}"></i></div></div>`).join('')||'<p class="empty">Lance ton premier minuteur 💪</p>'}</div></div>`;
};

/* ---------- Évolution des notes + objectifs ---------- */
const UE_COUL={get G(){return sombre()?'#e2bd66':'#1f3a6e'}};   // la courbe d'évolution change de couleur avec le thème
// Date d'une note : celle enregistrée, sinon celle cachée dans son identifiant (uid = horodatage en base 36)
const noteDate=n=>{if(n.date)return n.date;const t=parseInt(String(n.id||'').slice(0,-4),36);return t>1.5e12&&t<2.5e12?isoDay(new Date(t)):isoDay(new Date())};
const objectifs=()=>({G:10,...S.get('objectifs',{})});
const evoSeries=()=>{const ns=notesList().filter(n=>n.mod),dates=[...new Set(ns.map(noteDate))].sort();
  return {dates,series:Object.keys(UES).map(u=>({u,pts:dates.map(d=>ueAvg(u,null,ns.filter(n=>noteDate(n)<=d)).m)}))}};
let roEvo=null;
const drawEvo=()=>{
  const box=$('#evofig');if(!box)return;
  const draw=()=>{const W=box.clientWidth,H=box.clientHeight,{dates,series}=evoSeries();
    if(!dates.length){box.innerHTML='<p class="empty" style="padding:20px">Ajoute des notes pour voir ton évolution.</p>';return}
    const L=34,R=16,T=12,B=28,x=i=>dates.length<2?(L+W-R)/2:L+i*(W-L-R)/(dates.length-1),y=v=>T+(20-v)*(H-T-B)/20;
    const grille=[0,5,10,15,20].map(v=>`<line x1="${L}" x2="${W-R}" y1="${y(v)}" y2="${y(v)}" stroke="${v===10?'#b3262f':'#e3dac6'}" stroke-dasharray="${v===10?'5 4':''}"/><text x="${L-8}" y="${y(v)+4}" text-anchor="end" font-size="11" fill="#66635c" font-family="Inter,sans-serif">${v}</text>`).join('');
    const lignes=series.map(({u,pts})=>{const ok=pts.map((v,i)=>v===null?null:[x(i),y(v)]).filter(Boolean);
      return ok.length?`<polyline points="${ok.map(p=>p.join(',')).join(' ')}" fill="none" stroke="${UE_COUL[u]}" stroke-width="2.5" stroke-linejoin="round"/>${ok.map(p=>`<circle cx="${p[0]}" cy="${p[1]}" r="3.5" fill="${UE_COUL[u]}"/>`).join('')}`:''}).join('');
    const lab=i=>{const d=dates[i];return `${d.slice(8,10)}/${d.slice(5,7)}`};
    box.innerHTML=`<svg width="${W}" height="${H}">${grille}${lignes}<text x="${x(0)}" y="${H-8}" font-size="11" fill="#66635c" text-anchor="${dates.length<2?'middle':'start'}">${lab(0)}</text>${dates.length>1?`<text x="${x(dates.length-1)}" y="${H-8}" font-size="11" fill="#66635c" text-anchor="end">${lab(dates.length-1)}</text>`:''}</svg>`};
  draw();if(roEvo)roEvo.disconnect();roEvo=new ResizeObserver(draw);roEvo.observe(box);
};
const evoView=()=>{const o=objectifs();
  return `<div class="card" style="margin-bottom:16px"><h2>Évolution de ta moyenne</h2><div class="fig" id="evofig" style="min-height:260px;height:260px"></div>
   <div class="legend">${Object.entries(UES).map(([u,l])=>`<span><i style="background:${UE_COUL[u]}"></i>${l}</span>`).join('')}<span><i style="background:#ff5c7a;height:2px"></i>Seuil 10</span></div></div>
  <div class="grid">${Object.entries(UES).map(([u,l])=>{const m=ueAvg(u).m,ec=m===null?null:o[u]-m;
   return `<div class="card"><h2>${l}</h2><div style="display:flex;align-items:baseline;gap:10px"><div class="big" style="font-size:36px;color:${UE_COUL[u]}">${fx(m)}</div><span class="m" style="color:var(--mute)">objectif ${fx(+o[u])}</span></div>
    <div class="bar" style="position:relative;margin-top:10px"><i style="width:${m===null?0:m*5}%;background:${UE_COUL[u]}"></i><b style="position:absolute;top:-4px;left:calc(${o[u]*5}% - 1px);width:2px;height:16px;background:var(--ink)"></b></div>
    <p class="m" style="margin:10px 0 0;color:${ec===null?'var(--mute)':ec<=0?'var(--acc)':'var(--warn)'}">${ec===null?'Pas encore de note':ec<=0?'Objectif atteint ✓':`Il te manque ${fx(ec)} point${ec>=2?'s':''}`}</p></div>`}).join('')}</div>
  <div class="card" style="margin-top:16px"><h2>Mes objectifs</h2><form class="f" data-f="objectifs">${Object.entries(UES).map(([u,l])=>`<label style="display:grid;gap:4px;font-size:14px;color:var(--mute)">${l}<input name="${u}" type="number" step="0.5" min="0" max="20" value="${esc(o[u])}"></label>`).join('')}<button style="align-self:end">Enregistrer</button></form></div>`;
};

/* ---------- Panneau admin (compte admin à part) ---------- */
// L'app ne fait que CACHER ou MONTRER ce panneau. La vraie sécurité est dans le Worker :
// chaque action admin est refusée si le jeton n'est pas celui du compte ADMIN_ID.
const ADMIN_NAV=[['annonces','Annonces'],['infos','Infos EDT'],['biblio','Biblio'],['comptes','Comptes'],['stats','Stats']];
let adm=null;                                     // données du tableau de bord (comptes, annonces, infos)
const AV={};
const chargerAdmin=async()=>{try{const {ok,d}=await appelAdmin('/api/admin/etat');if(ok){adm=d;render()}else toast('Erreur : '+(d.erreur||'refusé'))}catch(e){toast('Worker injoignable')}};
const actionAdmin=async(chemin,corps,msg)=>{const {ok,d}=await appelAdmin(chemin,corps);toast(ok?(typeof msg==='function'?msg(d):msg):'Erreur : '+(d.erreur||'refusé'));if(ok)await chargerAdmin();return ok};
const enteteAdmin=(titre,sous)=>`<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px"><div><h1>${titre}</h1><p class="sub">${sous}</p></div><button class="ghost" data-logout style="flex:none">Déconnexion</button></div>`;
const attente=()=>adm?'':'<div class="card"><p class="empty">Chargement du tableau de bord…</p></div>';
const quand=iso=>iso?new Date(iso).toLocaleString('fr-FR',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}):'jamais';
const emailDe=id=>((adm?.utilisateurs||[]).find(u=>u.id===id)||{}).email||'compte supprimé';
const eleves=()=>(adm?.utilisateurs||[]).filter(u=>!u.admin);
AV.annonces=()=>`${enteteAdmin('<b>Annonces</b> 📣','Un message dans l\'app de tes utilisateurs + une notif')}
  <div class="card" style="margin-bottom:16px"><h2>Nouvelle annonce</h2><form class="f" data-f="annonce" style="grid-template-columns:1fr">
   <input name="titre" maxlength="80" placeholder="Titre (ex : Maintenance ce soir)" required>
   <textarea name="texte" rows="4" maxlength="1000" placeholder="Ton message…" required></textarea>
   <select name="email"><option value="">👥 Tout le monde</option>${eleves().map(u=>`<option value="${esc(u.email)}">👤 ${esc(u.email)}</option>`).join('')}</select>
   <button>Envoyer</button></form></div>
  ${attente()}${adm?`<div class="card"><h2>Déjà envoyées</h2>${adm.annonces.map(a=>`<div class="row"><span class="t">${esc(a.titre)}<div class="m">${quand(a.created_at)} · ${a.cible?'👤 '+esc(emailDe(a.cible)):'👥 tout le monde'}</div><div class="m" style="margin-top:4px;white-space:pre-wrap">${esc(a.texte)}</div></span><button class="x" data-adel="${esc(a.id)}" aria-label="Supprimer">×</button></div>`).join('')||'<p class="empty">Aucune annonce pour l\'instant.</p>'}</div>`:''}`;
AV.infos=()=>`${enteteAdmin('Infos <b>EDT</b> ℹ️','Un message collé sur un jour ou un cours, visible dans l\'EDT de tout le monde')}
  <div class="card" style="margin-bottom:16px"><h2>Nouvelle info</h2><form class="f" data-f="info">
   <input name="date" type="date" value="${isoDay(new Date())}" required><input name="debut" type="time" title="Heure de début du cours (laisse vide pour toute la journée)">
   <textarea name="texte" rows="2" maxlength="300" placeholder="Ex : DS reporté à jeudi, salle changée…" required style="grid-column:1/-1"></textarea>
   <label style="display:flex;gap:8px;align-items:center;grid-column:1/-1;font-size:14px"><input type="checkbox" name="notif" checked style="width:auto;min-height:0"> Prévenir aussi par notification</label>
   <button style="grid-column:1/-1">Publier</button></form>
   <p class="m" style="color:var(--mute);font-size:13px;margin:0">Heure : mets l'heure de début du cours concerné (ex : 08:15) pour que l'info s'affiche sur ce cours. Vide = toute la journée.</p></div>
  ${attente()}${adm?`<div class="card"><h2>Infos à venir</h2>${adm.infos.map(i=>`<div class="row"><span class="time">${fmtD(i.date)}${i.debut?'<br>'+esc(i.debut):''}</span><span class="t">${esc(i.texte)}</span><button class="x" data-idel="${esc(i.id)}" aria-label="Supprimer">×</button></div>`).join('')||'<p class="empty">Aucune info en cours.</p>'}</div>`:''}`;
// Code de la classe : choisi ici, gardé par le Worker (personne d'autre ne peut le lire)
const nouveauCode=()=>{const a='ABCDEFGHJKLMNPQRSTUVWXYZ23456789',r=crypto.getRandomValues(new Uint8Array(8));return 'GEA-'+[...r].map(x=>a[x%a.length]).join('').replace(/(.{4})/,'$1-')};
const inscriptionCard=()=>{const i=adm?.inscription;if(!i)return '';
  return `<div class="card" style="margin-bottom:16px;border-color:${i.ouvert?'var(--acc)':'var(--line)'}"><h2>Inscriptions ${i.ouvert?'<span class="tag">ouvertes</span>':'<span class="tag ds">fermées</span>'}</h2>
   ${i.ouvert?`<p style="margin:0 0 4px">Code de la classe actuel :</p><div style="font:700 26px var(--mono);color:var(--acc);letter-spacing:2px;margin:4px 0 12px;word-break:break-all">${esc(i.code)}</div>`:'<p class="m" style="color:var(--mute);margin:0 0 12px">Personne ne peut créer de compte. Ouvre les inscriptions avec un code quand tu veux accueillir de nouveaux élèves.</p>'}
   <form class="f" data-f="codeclasse" style="grid-template-columns:1fr auto"><input name="code" maxlength="30" minlength="6" placeholder="Nouveau code (ex : GEA1C-2026)" value="${esc(nouveauCode())}" required style="font-family:var(--mono);text-transform:uppercase"><button>${i.ouvert?'Changer':'Ouvrir'}</button></form>
   ${i.ouvert?'<button class="ghost" data-fermerinscr style="margin-top:4px">Fermer les inscriptions</button>':''}
   <p class="m" style="color:var(--mute);font-size:13px;margin:10px 0 0">Donne le code de vive voix, pas sur un groupe. Change-le après chaque vague d'inscriptions : l'ancien ne marchera plus. Les majuscules ne comptent pas.</p></div>`};
AV.comptes=()=>`${enteteAdmin('<b>Comptes</b> 👥','Gère les comptes de l\'app')}${attente()}${inscriptionCard()}
  ${adm?`<div class="card" style="margin-bottom:16px"><h2>${eleves().length} compte${eleves().length>1?'s':''}</h2>${eleves().map(u=>`<div class="row"><span class="t">${esc(u.email)}<div class="m">vu ${quand(u.derniere)} · créé le ${fmtD((u.cree||'').slice(0,10))}</div><div class="m" style="margin-top:4px">${u.notifs?'<span class="tag cy">🔔 notifs</span> ':''}${u.mfa?'<span class="tag">🔑 double auth.</span> ':''}${u.desactive?'<span class="tag ds">désactivé</span>':''}</div></span><button class="ghost" style="flex:none;font-size:14px;padding:6px 12px" data-ban="${esc(u.email)}" data-actif="${u.desactive?1:0}">${u.desactive?'Réactiver':'Désactiver'}</button>${u.mfa?`<button class="ghost" style="flex:none;font-size:14px;padding:6px 12px" data-mfareset="${esc(u.email)}" title="Téléphone perdu : efface sa double authentification">Réinit. 2FA</button>`:''}</div>`).join('')||'<p class="empty">Personne pour l\'instant.</p>'}</div>`:''}
  <div class="card"><h2>Mot de passe provisoire</h2><form class="f" data-f="adminreset" style="grid-template-columns:1fr"><select name="email" required><option value="">Choisis le compte…</option>${eleves().map(u=>`<option>${esc(u.email)}</option>`).join('')}</select><input name="pw" type="text" minlength="10" placeholder="Mot de passe provisoire (10 caractères min.)" required><button>Réinitialiser</button></form>
  <p class="m" style="color:var(--mute);font-size:13px;margin:0">Donne-le à la personne de vive voix, et dis-lui de le changer tout de suite dans Moi → Sécurité.</p></div>`;
AV.stats=()=>{if(!adm)return enteteAdmin('<b>Statistiques</b> 📊','')+attente();
  const us=eleves(),il7=Date.now()-7*864e5,lundi=mondayOf(isoDay(new Date()));
  const actifs=us.filter(u=>u.derniere&&Date.parse(u.derniere)>il7).length,notifs=us.filter(u=>u.notifs).length,nouveaux=us.filter(u=>(u.cree||'').slice(0,10)>=lundi).length;
  return `${enteteAdmin('<b>Statistiques</b> 📊','L\'app en chiffres')}
  <div class="tiles" style="margin-bottom:16px"><div class="tile"><span>Comptes</span><b>${us.length}</b></div><div class="tile"><span>Actifs (7 j)</span><b style="color:var(--acc)">${actifs}</b></div><div class="tile"><span>Notifs ON</span><b style="color:var(--cy)">${notifs}</b></div></div>
  <div class="card" style="margin-bottom:16px"><h2>Adoption</h2>
   ${[['Utilisent l\'app cette semaine',actifs],['Ont activé les notifications',notifs],['Nouveaux cette semaine',nouveaux]].map(([l,n])=>`<div style="margin:10px 0"><div style="display:flex;justify-content:space-between"><span style="font-size:14px">${l}</span><b style="font-family:var(--mono)">${n} / ${us.length}</b></div><div class="bar"><i style="width:${us.length?n/us.length*100:0}%"></i></div></div>`).join('')}</div>
  <div class="card"><h2>Dernières connexions</h2>${us.slice(0,8).map(u=>`<div class="row" style="padding:7px 0"><span class="t" style="font-size:14px">${esc(u.email)}</span><span class="m" style="color:var(--mute)">${quand(u.derniere)}</span></div>`).join('')||'<p class="empty">—</p>'}
   <p class="m" style="color:var(--mute);font-size:13px;margin:10px 0 0">🔒 Tu vois les comptes, pas leurs notes ni leurs données : elles restent privées.</p></div>
  <div class="card" style="margin-top:16px"><h2>Diagnostic du Worker 🩺</h2><p class="m" style="color:var(--mute);margin:0 0 10px">Vérifie les variables Cloudflare (sans jamais afficher les clés).</p>
   ${diag?`<dl class="res" style="font-size:14px">${Object.entries(diag).map(([k,v])=>`<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`:''}
   <button class="ghost" data-diag style="margin-top:10px">${diag?'Relancer':'Lancer le diagnostic'}</button></div>`};
let diag=null;

/* ---------- Annonces et infos EDT, côté élève ---------- */
const annonces=()=>S.get('annonces',[]);
const nonLues=()=>{const lu=S.get('annLu','');return annonces().filter(a=>a.created_at>lu)};
const infosDu=d=>S.get('edtInfos',[]).filter(x=>x.date===d);
const infoHtml=(i,jour)=>`<div class="info">ℹ️ ${jour?`<b>${fmtD(i.date)}${i.debut?' · '+esc(i.debut):''}</b> · `:i.debut?`<b>${esc(i.debut)}</b> · `:''}${esc(i.texte)}</div>`;
const majBadge=()=>{const a=document.querySelector('#nav a[data-k=moi]');if(a)a.classList.toggle('dot',!isAdmin&&nonLues().length>0)};
const chargerAnnonces=async()=>{
  if(!sb||!sbUser||isAdmin||mfa.requis||navigator.onLine===false)return;
  try{const avant=JSON.stringify([annonces(),S.get('edtInfos',[])]);
    const [a,i]=await Promise.all([sb.from('annonces').select('id,titre,texte,created_at').order('created_at',{ascending:false}).limit(20),
      sb.from('edt_infos').select('id,date,debut,texte').gte('date',addD(isoDay(new Date()),-7)).order('date')]);
    if(!a.error)S.raw('annonces',a.data);if(!i.error)S.raw('edtInfos',i.data);majBadge();
    if(JSON.stringify([annonces(),S.get('edtInfos',[])])!==avant&&['','#accueil','#moi','#edt'].includes(location.hash))render();
  }catch(e){}
};
const annoncesCard=()=>{const l=annonces().slice(0,10),nl=nonLues().map(a=>a.id);if(!l.length)return '';
  return `<div class="card" style="margin-bottom:16px"><h2>Annonces 📣</h2>${l.map(a=>`<div class="row"><span class="t">${esc(a.titre)} ${nl.includes(a.id)?'<span class="tag">Nouveau</span>':''}<div class="m">${quand(a.created_at)}</div><div class="m" style="margin-top:4px;white-space:pre-wrap;color:var(--ink)">${esc(a.texte)}</div></span></div>`).join('')}</div>`};

/* ---------- Réseau : sous-onglets ---------- */
let netTab='ip',netQ='',memoOS='linux';
const NETTABS=[['ip','Calcul IP'],['vlsm','VLSM'],['ipv6','IPv6'],['ports','Ports'],['masques','Masques'],['memo','Mémo']];
V.reseau=()=>{
  const tabs=`<div class="tabs">${NETTABS.map(([k,l])=>`<button class="${netTab===k?'':'ghost'}" data-net="${k}">${l}</button>`).join('')}</div>`;
  const body={
   ip:()=>`<div class="grid"><div class="card"><h2>Calculateur IP</h2><form class="f" data-f="ip" style="grid-template-columns:1fr auto"><input name="ip" value="192.168.1.10/24" placeholder="ex : 10.0.5.20/22" required><button>Calculer</button></form><div id="ipres"></div></div>
    <div class="card"><h2>Conversions</h2><form class="f" data-f="conv"><input name="v" value="200" required><select name="b"><option value="10">Décimal</option><option value="2">Binaire</option><option value="16">Hexa</option></select><button>Convertir</button></form><div id="convres"></div></div></div>`,
   vlsm:()=>`<div class="card"><h2>Découpage VLSM</h2><p class="m" style="color:var(--mute);margin:0 0 12px">Un sous-réseau par ligne : nom puis nombre d'hôtes. L'app range du plus gros au plus petit, comme en TD.</p>
    <form class="f" data-f="vlsm" style="grid-template-columns:1fr"><input name="base" value="192.168.10.0/24" placeholder="Réseau de départ, ex : 192.168.10.0/24" required><textarea name="list" rows="5" required>LAN Admin 50
LAN Profs 25
LAN Wifi 12
Lien R1-R2 2</textarea><button>Découper</button></form><div id="vlsmres"></div></div>`,
   ipv6:()=>`<div class="card"><h2>Outil IPv6</h2><form class="f" data-f="ipv6" style="grid-template-columns:1fr auto"><input name="a" value="2001:db8:0:0:8:800:200c:417a/64" required><button>Analyser</button></form><div id="v6res"></div>
    <p class="m" style="color:var(--mute);font-size:14px;margin:14px 0 0">Règles de compression : on enlève les 0 en tête de chaque groupe, et la plus longue suite de groupes à 0 devient <code>::</code> (une seule fois par adresse).</p></div>`,
   ports:()=>`<div class="card"><h2>Ports courants</h2><input data-q placeholder="Chercher : ssh, 443, dns…" value="${esc(netQ)}" style="margin-bottom:12px"><div id="qres">${portsList()}</div></div>`,
   masques:()=>`<div class="card"><h2>Masques de sous-réseau</h2><div class="scroll"><table class="tbl"><thead><tr><th>CIDR</th><th>Masque</th><th>Wildcard</th><th class="r">Adresses</th><th class="r">Hôtes</th></tr></thead><tbody>${Array.from({length:25},(_,i)=>i+8).map(c=>{const n=2**(32-c),m=2**32-n;return `<tr><td class="ok">/${c}</td><td>${intToIp(m)}</td><td>${intToIp(n-1)}</td><td class="r">${n.toLocaleString('fr-FR')}</td><td class="r">${(c>=31?(c===32?1:2):n-2).toLocaleString('fr-FR')}</td></tr>`}).join('')}</tbody></table></div>
    <p class="m" style="color:var(--mute);font-size:14px;margin:12px 0 0">Le wildcard est l'inverse du masque : on s'en sert dans les ACL et la commande <code>network</code> d'OSPF.</p></div>`,
   memo:()=>`<div class="card"><div class="tabs" style="margin-bottom:12px"><button class="${memoOS==='linux'?'':'ghost'}" data-os="linux">Linux</button><button class="${memoOS==='cisco'?'':'ghost'}" data-os="cisco">Cisco IOS</button></div><input data-q placeholder="Chercher une commande ou une action…" value="${esc(netQ)}" style="margin-bottom:12px"><div id="qres">${memoList()}</div></div>`
  };
  return `<h1>Outils <b>réseau</b></h1><p class="sub">Calculs, mémos et références</p>${tabs}${body[netTab]()}`;
};

delete V.reseau; // les outils réseau (calcul IP, VLSM…) servent en R&T, pas en GEA : on retire l'onglet

/* ---------- Rendu + routage ---------- */
const render=()=>{
  if(doitSeConnecter()){document.body.classList.add('gate');$('#view').innerHTML=sbUser&&mfa.requis?vCodeMfa():recovery?vNouveauMdp():vLogin();return}
  document.body.classList.remove('gate');
  let k=location.hash.slice(1);
  if(isAdmin==='mfa'){document.body.classList.add('gate');$('#view').innerHTML=vAdminMfa();return}
  if(isAdmin){if(!AV[k])k='annonces';$('#view').innerHTML=AV[k]();document.querySelectorAll('#nav a').forEach(a=>a.classList.toggle('on',a.dataset.k===k));return}
  if(SOUS_ETUDES[k]){etudesTab=k;k='etudes'}              // #devoirs → Études / Devoirs
  if(!V[k])k='accueil';
  $('#view').innerHTML=V[k]();
  document.querySelectorAll('#nav a').forEach(a=>a.classList.toggle('on',a.dataset.k===k));
  const sub=k==='etudes'?etudesTab:k;
  if(sub==='revisions'&&revTab==='pdf'&&guideVue==='moi')listPdf();
  if(sub==='revisions'&&revTab==='prof')scrollChat();
  if(k==='edt')ensureWeek(edtDay||firstDay());
  if(k==='accueil')loadTrajet();
  if(k==='moi'&&nonLues().length){S.set('annLu',annonces()[0].created_at);majBadge()}
  if(k==='notes'&&notesTab==='evo')drawEvo();
  if(sub==='reseau'){if(netTab==='ip'){calcIp('192.168.1.10/24');conv('200',10)}if(netTab==='vlsm')calcVlsm($('[name=base]').value,$('[name=list]').value);if(netTab==='ipv6')calcV6($('[name=a]').value)}
};
addEventListener('hashchange',render);
/* Glisser le doigt pour changer de jour (comme sur Pronote) */
{let sx=0,sy=0;
 document.addEventListener('touchstart',e=>{sx=e.touches[0].clientX;sy=e.touches[0].clientY},{passive:true});
 document.addEventListener('touchend',e=>{if(location.hash!=='#edt'||edtMode!=='jour'||!e.target.closest('#tlcard'))return;
  const dx=e.changedTouches[0].clientX-sx,dy=e.changedTouches[0].clientY-sy;if(Math.abs(dx)<60||Math.abs(dy)>50)return;
  let d=addD(edtDay,dx<0?1:-1);while([0,6].includes(new Date(d+'T12:00').getDay()))d=addD(d,dx<0?1:-1);edtDay=d;render()},{passive:true});}

/* ---------- Outils réseau ---------- */
const ipToInt=s=>{const p=s.split('.');if(p.length!==4||p.some(x=>!/^\d+$/.test(x)||+x>255))return null;return p.reduce((a,x)=>a*256+ +x,0)};
const intToIp=n=>[24,16,8,0].map(s=>Math.floor(n/2**s)%256).join('.');
const bin=n=>[24,16,8,0].map(s=>(Math.floor(n/2**s)%256).toString(2).padStart(8,'0')).join('.');
const calcIp=v=>{
  const out=$('#ipres');const [a,c]=v.trim().split('/');const ip=ipToInt(a||''),cidr=+c;
  if(ip===null||!/^\d+$/.test(c||'')||cidr>32){out.innerHTML='<p class="ko">Format attendu : 192.168.1.10/24</p>';return}
  const size=2**(32-cidr),net=Math.floor(ip/size)*size,bc=net+size-1,mask=2**32-size;
  const hosts=cidr>=31?(cidr===32?1:2):size-2;
  const cls=+a.split('.')[0]<128?'A':+a.split('.')[0]<192?'B':+a.split('.')[0]<224?'C':'D/E';
  out.innerHTML=`<dl class="res"><dt>Masque</dt><dd>${intToIp(mask)}</dd><dt>Réseau</dt><dd class="ok">${intToIp(net)}/${cidr}</dd><dt>Broadcast</dt><dd>${intToIp(bc)}</dd><dt>1re hôte</dt><dd>${cidr>=31?intToIp(net):intToIp(net+1)}</dd><dt>Dernière</dt><dd>${cidr>=31?intToIp(bc):intToIp(bc-1)}</dd><dt>Nb hôtes</dt><dd>${hosts.toLocaleString('fr-FR')}</dd><dt>Classe</dt><dd>${cls}</dd><dt>IP bin</dt><dd>${bin(ip)}</dd><dt>Masque bin</dt><dd>${bin(mask)}</dd></dl>`;
};
const conv=(v,b)=>{
  const out=$('#convres');const ok={2:/^[01]+$/,10:/^\d+$/,16:/^[0-9a-f]+$/i}[b].test(v.trim());const n=ok?parseInt(v.trim(),b):NaN;
  out.innerHTML=isNaN(n)?'<p class="ko">Valeur invalide pour cette base</p>':`<dl class="res"><dt>Décimal</dt><dd>${n}</dd><dt>Binaire</dt><dd class="ok">${n.toString(2).replace(/\B(?=(\d{4})+$)/g,' ')}</dd><dt>Hexa</dt><dd>0x${n.toString(16).toUpperCase()}</dd></dl>`;
};

/* ---------- Données : ports ---------- */
const PORTS=[
 [20,'TCP','FTP (données)','Transfert de fichiers, canal des données'],[21,'TCP','FTP (contrôle)','Transfert de fichiers, canal des commandes'],
 [22,'TCP','SSH','Connexion à distance chiffrée (et SFTP/SCP)'],[23,'TCP','Telnet','Connexion à distance NON chiffrée, à éviter'],
 [25,'TCP','SMTP','Envoi de mails entre serveurs'],[53,'UDP/TCP','DNS','Traduction nom de domaine → adresse IP'],
 [67,'UDP','DHCP (serveur)','Attribution automatique d\'adresses IP'],[68,'UDP','DHCP (client)','Le client reçoit son adresse IP'],
 [69,'UDP','TFTP','Transfert simple (sauvegarde de config Cisco)'],[80,'TCP','HTTP','Web non chiffré'],
 [110,'TCP','POP3','Récupération de mails (téléchargement)'],[123,'UDP','NTP','Synchronisation de l\'heure'],
 [143,'TCP','IMAP','Consultation de mails sur le serveur'],[161,'UDP','SNMP','Supervision des équipements réseau'],
 [162,'UDP','SNMP Trap','Alertes envoyées par les équipements'],[179,'TCP','BGP','Routage entre opérateurs (Internet)'],
 [389,'TCP','LDAP','Annuaire (comptes utilisateurs, Active Directory)'],[443,'TCP','HTTPS','Web chiffré (TLS)'],
 [445,'TCP','SMB','Partage de fichiers Windows'],[465,'TCP','SMTPS','Envoi de mails chiffré'],
 [500,'UDP','IKE','Négociation des tunnels VPN IPsec'],[514,'UDP','Syslog','Envoi des journaux vers un serveur'],
 [520,'UDP','RIP','Protocole de routage RIP'],[587,'TCP','SMTP (soumission)','Envoi de mails par un client'],
 [636,'TCP','LDAPS','Annuaire LDAP chiffré'],[993,'TCP','IMAPS','IMAP chiffré'],[995,'TCP','POP3S','POP3 chiffré'],
 [1194,'UDP','OpenVPN','VPN OpenVPN (port par défaut)'],[1433,'TCP','MS SQL','Base de données Microsoft SQL Server'],
 [1812,'UDP','RADIUS','Authentification (Wi-Fi entreprise, 802.1X)'],[3306,'TCP','MySQL','Base de données MySQL / MariaDB'],
 [3389,'TCP','RDP','Bureau à distance Windows'],[5060,'UDP/TCP','SIP','Téléphonie sur IP (signalisation)'],
 [5432,'TCP','PostgreSQL','Base de données PostgreSQL'],[8080,'TCP','HTTP alternatif','Web, souvent pour des proxys ou tests'],
 [51820,'UDP','WireGuard','VPN WireGuard (port par défaut)']];
const norm=s=>String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'');
const portsList=()=>{const q=norm(netQ);const l=PORTS.filter(p=>!q||norm(p.join(' ')).includes(q));
  return l.length?`<div class="scroll"><table class="tbl"><thead><tr><th class="r">Port</th><th>Proto</th><th>Service</th><th>À quoi ça sert</th></tr></thead><tbody>${l.map(p=>`<tr><td class="r ok">${p[0]}</td><td>${p[1]}</td><td><b>${esc(p[2])}</b></td><td class="d">${esc(p[3])}</td></tr>`).join('')}</tbody></table></div>`:'<p class="empty">Aucun port trouvé.</p>'};

/* ---------- Données : mémo de commandes ---------- */
const MEMO={linux:[
 ['Se déplacer',[['pwd','Affiche le dossier où tu te trouves'],['ls -la','Liste tout le contenu, fichiers cachés et droits compris'],['cd /etc','Va dans le dossier /etc (cd .. = remonter d\'un cran)'],['mkdir -p a/b/c','Crée des dossiers, y compris les parents manquants']]],
 ['Fichiers',[['cp -r source dest','Copie un fichier ou un dossier entier'],['mv ancien nouveau','Déplace ou renomme'],['rm -r dossier','Supprime (définitivement, pas de corbeille !)'],['cat fichier','Affiche le contenu d\'un fichier'],['less fichier','Lit un long fichier page par page (q pour quitter)'],['tail -f /var/log/syslog','Suit un journal en direct'],['nano fichier','Édite un fichier (Ctrl+O sauver, Ctrl+X quitter)'],['find / -name "*.conf"','Cherche des fichiers par nom'],['grep -ri "motif" dossier','Cherche un texte dans des fichiers']]],
 ['Droits',[['chmod 755 script.sh','Droits rwx pour le propriétaire, r-x pour les autres'],['chown user:groupe fichier','Change le propriétaire d\'un fichier'],['sudo commande','Lance une commande en administrateur (root)']]],
 ['Réseau',[['ip a','Affiche les interfaces et leurs adresses IP'],['ip r','Affiche la table de routage (passerelle par défaut)'],['sudo ip link set eth0 up','Active une interface'],['ping -c 4 8.8.8.8','Teste la connectivité (4 paquets)'],['traceroute 8.8.8.8','Montre les routeurs traversés'],['ss -tulpn','Ports ouverts et programmes qui écoutent'],['dig google.com','Interroge le DNS (nslookup marche aussi)'],['curl -I https://site.fr','Affiche les en-têtes HTTP d\'un site'],['cat /etc/resolv.conf','Montre les serveurs DNS utilisés'],['sudo tcpdump -i eth0','Capture le trafic (Wireshark en ligne de commande)']]],
 ['Système',[['sudo apt update && sudo apt upgrade','Met à jour la liste des paquets puis le système'],['sudo apt install paquet','Installe un logiciel'],['systemctl status ssh','État d\'un service'],['sudo systemctl restart ssh','Redémarre un service'],['journalctl -u ssh','Journaux d\'un service'],['ps aux','Liste tous les processus'],['top','Processus et ressources en direct (q pour quitter)'],['kill 1234','Arrête le processus n°1234'],['df -h','Espace disque'],['free -h','Mémoire vive utilisée'],['uname -a','Version du noyau et du système'],['sudo adduser nom','Crée un utilisateur'],['history','Historique des commandes tapées']]]],
 cisco:[
 ['Modes',[['enable','Passe en mode privilégié (Router#)'],['configure terminal','Entre en mode configuration globale'],['interface g0/0','Configure une interface précise'],['exit','Remonte d\'un niveau'],['end','Revient directement au mode privilégié'],['do show ip int brief','Lance un show sans quitter le mode config']]],
 ['Configuration de base',[['hostname R1','Donne un nom à l\'équipement'],['enable secret MotDePasse','Mot de passe chiffré du mode privilégié'],['service password-encryption','Chiffre les mots de passe en clair de la config'],['banner motd #Accès réservé#','Message affiché à la connexion'],['no ip domain-lookup','Évite l\'attente quand tu tapes une commande inconnue'],['copy running-config startup-config','Sauvegarde la config (sinon perdue au redémarrage)'],['show running-config','Affiche la config en cours']]],
 ['Interfaces',[['ip address 192.168.1.1 255.255.255.0','Donne une adresse IP à l\'interface'],['no shutdown','Allume l\'interface (éteinte par défaut sur un routeur)'],['description Vers SW1','Ajoute une description'],['show ip interface brief','Résumé : IP et état de chaque interface']]],
 ['Accès à distance (SSH)',[['ip domain-name lab.local','Nom de domaine, nécessaire pour les clés'],['crypto key generate rsa modulus 2048','Génère les clés de chiffrement'],['username admin secret MotDePasse','Crée un compte local'],['ip ssh version 2','Force SSH version 2'],['line vty 0 4','Configure les lignes d\'accès à distance'],['transport input ssh','Autorise uniquement SSH (pas Telnet)'],['login local','Utilise les comptes locaux pour se connecter']]],
 ['VLAN (switch)',[['vlan 10','Crée le VLAN 10'],['name ADMIN','Nomme le VLAN'],['switchport mode access','Port pour un PC (un seul VLAN)'],['switchport access vlan 10','Met le port dans le VLAN 10'],['switchport mode trunk','Port qui transporte plusieurs VLAN'],['switchport trunk allowed vlan 10,20','Limite les VLAN autorisés sur le trunk'],['show vlan brief','Liste les VLAN et leurs ports'],['show interfaces trunk','Affiche les trunks']]],
 ['Routage',[['ip route 0.0.0.0 0.0.0.0 192.168.1.254','Route par défaut vers la passerelle'],['router ospf 1','Active OSPF (processus 1)'],['network 10.0.0.0 0.0.0.255 area 0','Annonce un réseau dans OSPF (avec un wildcard)'],['interface g0/0.10','Sous-interface pour le router-on-a-stick'],['encapsulation dot1Q 10','Associe la sous-interface au VLAN 10'],['show ip route','Affiche la table de routage']]],
 ['DHCP',[['ip dhcp excluded-address 192.168.1.1 192.168.1.10','Adresses à ne jamais distribuer'],['ip dhcp pool LAN','Crée une plage DHCP'],['network 192.168.1.0 255.255.255.0','Réseau distribué par le pool'],['default-router 192.168.1.1','Passerelle donnée aux clients'],['dns-server 8.8.8.8','DNS donné aux clients']]],
 ['Diagnostic',[['ping 192.168.1.2','Teste la connectivité'],['traceroute 8.8.8.8','Chemin suivi par les paquets'],['show cdp neighbors','Voisins Cisco directement connectés'],['show mac address-table','Table MAC du switch'],['show ip arp','Table ARP (IP ↔ MAC)']]]]};
const memoList=()=>{const q=norm(netQ);
  const out=MEMO[memoOS].map(([cat,cmds])=>{const l=cmds.filter(c=>!q||norm(c.join(' ')+' '+cat).includes(q));
    return l.length?`<h2 style="margin-top:16px">${esc(cat)}</h2>`+l.map(([c,d])=>`<div class="row"><span class="t"><code class="cmd">${esc(c)}</code><div class="m">${esc(d)}</div></span><button class="ghost" data-copy="${esc(c)}" style="min-height:36px;padding:0 10px;font-size:14px">Copier</button></div>`).join(''):''}).join('');
  return out||'<p class="empty">Aucune commande trouvée.</p>'};

/* ---------- VLSM ---------- */
const calcVlsm=(base,txt)=>{
  const out=$('#vlsmres');const [a,c]=base.trim().split('/');const ip=ipToInt(a||''),cidr=+c;
  if(ip===null||!/^\d+$/.test(c||'')||cidr>30){out.innerHTML='<p class="ko">Réseau de départ attendu : 192.168.10.0/24</p>';return}
  const size=2**(32-cidr),net=Math.floor(ip/size)*size,end=net+size;
  const needs=txt.split('\n').map(l=>l.trim()).filter(Boolean).map(l=>{const m=l.match(/^(.*?)[\s:;,=]+(\d+)$/);return m?{nom:m[1].trim()||'Sous-réseau',h:+m[2]}:null});
  if(!needs.length||needs.some(n=>!n||n.h<1)){out.innerHTML='<p class="ko">Chaque ligne doit finir par un nombre d\'hôtes, ex : LAN Admin 50</p>';return}
  needs.sort((x,y)=>y.h-x.h);
  let cur=net,ok=true;
  const rows=needs.map(n=>{const blk=Math.max(4,2**Math.ceil(Math.log2(n.h+2))),p=32-Math.log2(blk);cur=Math.ceil(cur/blk)*blk;const r={...n,blk,p,net:cur,fit:cur+blk<=end};if(!r.fit)ok=false;cur+=blk;return r});
  const used=Math.min(cur,end)-net;
  out.innerHTML=`<p class="${ok?'ok':'ko'}" style="margin:14px 0 8px">${ok?`✓ Tout rentre : ${used} adresses utilisées sur ${size} (${Math.round(used/size*100)} %)`:'✗ Ça ne rentre pas dans ce réseau : prends un préfixe plus grand.'}</p>
  <div class="scroll"><table class="tbl"><thead><tr><th>Nom</th><th class="r">Demandés</th><th class="r">Dispo</th><th>Réseau</th><th>Masque</th><th>1re → dernière</th><th>Broadcast</th></tr></thead><tbody>${rows.map(r=>`<tr${r.fit?'':' class="ko"'}><td><b>${esc(r.nom)}</b></td><td class="r">${r.h}</td><td class="r">${r.blk-2}</td><td class="ok">${intToIp(r.net)}/${r.p}</td><td>${intToIp(2**32-r.blk)}</td><td>${intToIp(r.net+1)} → ${intToIp(r.net+r.blk-2)}</td><td>${intToIp(r.net+r.blk-1)}</td></tr>`).join('')}</tbody></table></div>`;
};

/* ---------- IPv6 ---------- */
const v6parse=s=>{
  s=s.trim().toLowerCase();let pfx=null;
  if(s.includes('/')){const [x,p]=s.split('/');s=x;if(!/^\d+$/.test(p)||+p>128)return null;pfx=+p}
  if(!/^[0-9a-f:]+$/.test(s))return null;const dbl=s.split('::');if(dbl.length>2)return null;
  const L=dbl[0]?dbl[0].split(':'):[],R=dbl.length===2&&dbl[1]?dbl[1].split(':'):[];
  if(dbl.length===1&&L.length!==8)return null;if(dbl.length===2&&L.length+R.length>7)return null;
  const g=[...L,...Array(8-L.length-R.length).fill('0'),...R];if(g.some(x=>!/^[0-9a-f]{1,4}$/.test(x)))return null;
  return {g:g.map(x=>parseInt(x,16)),pfx};
};
const v6str=g=>{ // forme compressée (RFC 5952)
  let best=-1,len=0;for(let i=0;i<8;){if(g[i]===0){let j=i;while(j<8&&g[j]===0)j++;if(j-i>len&&j-i>=2){best=i;len=j-i}i=j}else i++}
  const h=g.map(x=>x.toString(16));if(best<0)return h.join(':');
  return h.slice(0,best).join(':')+'::'+h.slice(best+len).join(':');
};
const v6type=g=>{const a=g[0];
  if(g.every(x=>x===0))return 'Non spécifiée (::) — « pas encore d\'adresse »';
  if(g.slice(0,7).every(x=>x===0)&&g[7]===1)return 'Boucle locale (::1) — équivalent de 127.0.0.1';
  if(g.slice(0,5).every(x=>x===0)&&g[5]===0xffff)return 'IPv4 mappée (::ffff:0:0/96)';
  if(a===0x2001&&g[1]===0xdb8)return 'Documentation (2001:db8::/32) — réservée aux exemples';
  if((a&0xffc0)===0xfe80)return 'Lien-local (fe80::/10) — ne sort jamais du réseau local';
  if((a&0xfe00)===0xfc00)return 'Unique locale (fc00::/7) — équivalent des adresses privées';
  if((a&0xff00)===0xff00)return 'Multicast (ff00::/8) — envoi à un groupe';
  if((a&0xe000)===0x2000)return 'Globale unicast (2000::/3) — routable sur Internet';
  return 'Autre / réservée'};
const calcV6=s=>{const out=$('#v6res'),r=v6parse(s);
  if(!r){out.innerHTML='<p class="ko">Adresse IPv6 invalide (8 groupes de 4 chiffres hexa max, un seul ::)</p>';return}
  const full=r.g.map(x=>x.toString(16).padStart(4,'0')).join(':');
  let net='';if(r.pfx!==null){const n=r.g.map((x,i)=>{const bits=Math.max(0,Math.min(16,r.pfx-i*16));return bits===0?0:x&(0xffff<<(16-bits)&0xffff)});net=v6str(n)+'/'+r.pfx}
  out.innerHTML=`<dl class="res"><dt>Complète</dt><dd>${full}</dd><dt>Compressée</dt><dd class="ok">${v6str(r.g)}${r.pfx!==null?'/'+r.pfx:''}</dd><dt>Type</dt><dd>${esc(v6type(r.g))}</dd>${net?`<dt>Préfixe</dt><dd>${net}</dd><dt>Partie hôte</dt><dd>${128-r.pfx} bits</dd>`:''}</dl>`;
};

/* ---------- Quiz (générés par l'IA à partir de tes cours, ou depuis tes flashcards) ---------- */
let quizRun=null,quizBusy=false,quizSrc='pdf';
const quizs=()=>S.get('quiz',[]);
// Récupère un PDF : d'abord sur l'appareil, sinon dans le cloud
const chargerPdf=async id=>{
  let p;try{p=await tx('readonly',s=>s.get(id))}catch(e){p=memPdf.find(x=>x.id===id)}
  if(!p&&sbUser){const m=S.get('pdfmeta',[]).find(x=>x.id===id);toast('Téléchargement…');
    const {data,error}=await sb.storage.from('guides').download(pdfPath(id));
    if(!error&&m){p={...m,blob:data};try{await tx('readwrite',s=>s.put(p))}catch(e){memPdf.push(p)}}}
  return p};
// Lit le TEXTE de chaque page (pas l'image) avec pdf.js
const textePdf=async blob=>{pdfjsLib.GlobalWorkerOptions.workerSrc='https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  const doc=await pdfjsLib.getDocument({data:await blob.arrayBuffer()}).promise;let t='';
  for(let i=1;i<=doc.numPages;i++){const c=await (await doc.getPage(i)).getTextContent();t+=c.items.map(x=>x.str).join(' ')+'\n'}
  return t.replace(/[ \t]+/g,' ').trim()};
const PARTIE=60000;   // un long cours est coupé en parties (l'IA ne lit pas tout d'un coup)
let quizTexte={id:null,t:''};
const genererQuiz=async(texte,titre,module,nb)=>{
  if(quizBusy)return;quizBusy=true;render();
  try{const {data:{session}}=await sb.auth.getSession();
    const r=await fetch(apiBase()+'/api/quiz',{method:'POST',headers:{Authorization:'Bearer '+session.access_token,'Content-Type':'application/json'},body:JSON.stringify({texte,titre,nb})});
    const d=await r.json().catch(()=>({}));
    if(!r.ok){toast(d.erreur||'Erreur '+r.status);return}
    const q={id:uid(),titre,module:module||'Autre',source:'ia',cree:isoDay(new Date()),questions:d.questions,essais:[]};
    S.set('quiz',[q,...quizs()].slice(0,40));toast(`Quiz prêt ✓ (encore ${d.reste} aujourd'hui)`);lancerQuiz(q.id);
  }catch(e){toast('Pas de réseau : la génération a besoin d\'Internet')}
  finally{quizBusy=false;render()}};
// Sans IA : QCM fabriqué avec tes flashcards (les mauvaises réponses viennent de tes autres cartes)
const quizCartes=module=>{const cs=S.get('cards',[]).filter(c=>!module||c.module===module);
  if(cs.length<4){toast('Il faut au moins 4 flashcards dans ce module');return}
  const mel=a=>a.map(x=>[Math.random(),x]).sort((a,b)=>a[0]-b[0]).map(x=>x[1]);
  const questions=mel(cs).slice(0,10).map(c=>{const faux=mel(cs.filter(x=>x.id!==c.id&&x.r!==c.r).map(x=>x.r)).slice(0,3),choix=mel([c.r,...faux]);
    return {q:c.q,choix,bonne:choix.indexOf(c.r),explication:'Réponse de ta flashcard.'}}).filter(x=>x.choix.length===4);
  const q={id:uid(),titre:'Flashcards '+(module||'tous modules'),module:module||'Autre',source:'cartes',cree:isoDay(new Date()),questions,essais:[]};
  S.set('quiz',[q,...quizs()].slice(0,40));lancerQuiz(q.id)};
const lancerQuiz=id=>{quizRun={id,i:0,rep:[]};revTab='quiz';render()};
const quizPlay=()=>{const q=quizs().find(x=>x.id===quizRun.id);if(!q){quizRun=null;return quizView()}
  const fin=quizRun.i>=q.questions.length;
  if(fin){const bons=quizRun.rep.filter((r,i)=>r===q.questions[i].bonne).length,tot=q.questions.length,pct=Math.round(bons/tot*100);
    const rates=q.questions.filter((x,i)=>quizRun.rep[i]!==x.bonne);
    return `<div class="card" style="text-align:center"><p class="m" style="color:var(--mute);margin:0">${esc(q.titre)}</p><div class="big" style="font-size:64px;margin:10px 0;color:${pct>=50?'var(--acc)':'var(--bad)'}">${bons}<small>/${tot}</small></div>
     <p style="margin:0 0 16px">${pct>=80?'Excellent, tu maîtrises 🔥':pct>=50?'Pas mal ! Revois les erreurs 💪':'On révise encore un peu, tu vas y arriver 📚'}</p>
     <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">${rates.length?`<button data-qcards>➕ ${rates.length} erreur${rates.length>1?'s':''} en flashcards</button>`:''}<button class="ghost" data-qgo="${esc(q.id)}">Recommencer</button><button class="ghost" data-qquit>Terminer</button></div></div>
     ${rates.length?`<div class="card" style="margin-top:16px"><h2>À revoir</h2>${rates.map(x=>`<div class="row"><span class="t">${esc(x.q)}<div class="m" style="color:var(--acc);margin-top:4px">✓ ${esc(x.choix[x.bonne])}</div><div class="m" style="margin-top:2px">${esc(x.explication)}</div></span></div>`).join('')}</div>`:''}`}
  const x=q.questions[quizRun.i],r=quizRun.rep[quizRun.i],rep=r!==undefined;
  return `<div class="card"><div style="display:flex;justify-content:space-between;align-items:center;gap:10px"><span class="m" style="color:var(--mute)">${esc(q.titre)}</span><button class="x" data-qquit aria-label="Quitter">×</button></div>
   <div class="bar" style="margin:10px 0 16px"><i style="width:${quizRun.i/q.questions.length*100}%"></i></div>
   <p class="m" style="color:var(--cy);margin:0 0 6px;font-family:var(--mono)">Question ${quizRun.i+1} / ${q.questions.length}</p>
   <h3 style="margin:0 0 16px;font-size:19px;line-height:1.35">${esc(x.q)}</h3>
   <div class="qchoix">${x.choix.map((c,j)=>`<button class="ghost ${rep?(j===x.bonne?'bon':j===r?'faux':'off'):''}" data-qrep="${j}" ${rep?'disabled':''}><b>${'ABCD'[j]}</b>${esc(c)}</button>`).join('')}</div>
   ${rep?`<div class="info" style="margin:14px 0 0;${r===x.bonne?'':'border-color:var(--bad);background:rgba(179,38,47,.08)'}"><b>${r===x.bonne?'Bonne réponse ✓':'Raté ✗'}</b> ${esc(x.explication)}</div><button data-qnext style="width:100%;margin-top:12px">${quizRun.i+1<q.questions.length?'Question suivante →':'Voir mon score'}</button>`:''}</div>`};
const quizView=()=>{if(quizRun)return quizPlay();
  const meta=S.get('pdfmeta',[]),cartes=S.get('cards',[]),modsC=[...new Set(cartes.map(c=>c.module))].sort(),l=quizs();
  const der=q=>q.essais.length?q.essais[q.essais.length-1]:null;
  return `<div class="grid"><div class="card"><h2>Nouveau quiz 🧠</h2>
   <div class="chips" style="margin-bottom:12px"><button class="${quizSrc==='pdf'?'on':''}" data-qsrc="pdf">📄 Guide PDF</button><button class="${quizSrc==='texte'?'on':''}" data-qsrc="texte">✍️ Texte</button><button class="${quizSrc==='cartes'?'on':''}" data-qsrc="cartes">🃏 Flashcards</button></div>
   ${quizSrc==='pdf'?(meta.length?`<form class="f" data-f="qpdf" style="grid-template-columns:1fr"><select name="id" required>${meta.map(p=>`<option value="${esc(p.id)}">${esc(p.module)} · ${esc(p.name)}</option>`).join('')}</select>
     <select name="nb"><option value="5">5 questions</option><option value="8" selected>8 questions</option><option value="12">12 questions</option><option value="15">15 questions</option></select>
     <button ${quizBusy?'disabled':''}>${quizBusy?'⏳ L\'IA lit ton cours… (10 à 30 s)':'✨ Générer le quiz'}</button></form>`:'<p class="empty">Dépose d\'abord un guide PDF dans l\'onglet Guides.</p>')
   :quizSrc==='texte'?`<form class="f" data-f="qtexte" style="grid-template-columns:1fr"><input name="titre" placeholder="Titre (ex : Compta · Le bilan)" required><input name="module" placeholder="Matière (ex : Comptabilité)"><textarea name="texte" rows="7" placeholder="Colle ici le texte de ton cours (au moins quelques paragraphes)" required></textarea>
     <select name="nb"><option value="5">5 questions</option><option value="8" selected>8 questions</option><option value="12">12 questions</option><option value="15">15 questions</option></select><button ${quizBusy?'disabled':''}>${quizBusy?'⏳ L\'IA lit ton cours… (10 à 30 s)':'✨ Générer le quiz'}</button></form>`
   :(modsC.length?`<form class="f" data-f="qcartes" style="grid-template-columns:1fr"><select name="module"><option value="">Tous les modules</option>${modsC.map(m=>`<option>${esc(m)}</option>`).join('')}</select><button>▶ Lancer (sans IA, marche hors ligne)</button></form>`:'<p class="empty">Crée d\'abord des flashcards.</p>')}
   <p class="m" style="color:var(--mute);font-size:13px;margin:10px 0 0">${quizSrc==='cartes'?'Les mauvaises réponses sont tirées de tes autres flashcards : il en faut au moins 4.':'L\'IA lit ton cours et invente les questions. Elle peut se tromper : en cas de doute, vérifie dans ton cours. Elle lit ton cours en entier (jusqu\'à ~40 pages). Limite : 10 quiz IA par jour.'}</p>
   ${quizTexte.parties>1?`<p class="m" style="color:var(--warn);font-size:13px;margin:8px 0 0">Ce cours est long : l'IA a travaillé sur la partie ${quizTexte.n} / ${quizTexte.parties}. Relance pour la partie suivante.</p>`:''}</div>
  <div class="card"><h2>Mes quiz</h2>${l.map(q=>{const e=der(q);return `<div class="row"><span class="t">${esc(q.titre)}<div class="m">${q.source==='ia'?'✨ IA':'🃏 Flashcards'} · ${q.questions.length} questions${e?` · dernier score <b class="${e.score/e.total>=.5?'ok':'ko'}">${e.score}/${e.total}</b>`:''}</div></span><button class="ghost" style="flex:none" data-qgo="${esc(q.id)}">▶</button><button class="x" data-qdel="${esc(q.id)}" aria-label="Supprimer">×</button></div>`}).join('')||'<p class="empty">Aucun quiz pour l\'instant.</p>'}</div></div>`};

/* ---------- Prof IA : poser des questions sur un cours ---------- */
let profDoc=S.get('profDoc',''),profBusy=false;
const profMsgs=()=>S.get('profChat',[]);
const textes={};                                   // texte des PDF déjà lus (pour ne pas les relire à chaque question)
const texteDe=async id=>{if(textes[id])return textes[id];const p=await chargerPdf(id);if(!p)throw new Error('pdf');return textes[id]=await textePdf(p.blob)};
// Mini « markdown » : **gras**, `code`, listes et retours à la ligne (après avoir échappé le HTML !)
const md=t=>esc(t).replace(/```([\s\S]*?)```/g,(_,c)=>`<pre>${c.trim()}</pre>`).replace(/`([^`\n]+)`/g,'<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g,'<b>$1</b>')
  .replace(/^#{1,4} (.+)$/gm,'<b>$1</b>').replace(/^\s*[-*•] (.+)$/gm,'<span class="li">$1</span>').replace(/\n/g,'<br>').replace(/<\/span><br>/g,'</span>');
const PROF_IDEES=['Explique-moi ce cours simplement','Quelles sont les notions les plus importantes ?','Fais-moi un résumé en 10 lignes','Donne-moi un exercice corrigé'];
const profView=()=>{const meta=S.get('pdfmeta',[]),m=profMsgs(),doc=meta.find(p=>p.id===profDoc);
  return `<div class="card prof"><div style="display:flex;gap:8px;align-items:center;margin-bottom:12px"><select data-profdoc style="flex:1"><option value="">🌐 Sans cours (question générale)</option>${meta.map(p=>`<option value="${esc(p.id)}" ${p.id===profDoc?'selected':''}>📄 ${esc(p.module)} · ${esc(p.name)}</option>`).join('')}</select>${m.length?'<button class="ghost" data-profnew title="Nouvelle conversation" style="flex:none">↺</button>':''}</div>
   <div class="chat" id="chat">${m.length?m.map(x=>`<div class="bulle ${x.role==='user'?'moi':'ia'}">${x.role==='user'?esc(x.content).replace(/\n/g,'<br>'):md(x.content)}</div>`).join('')+(profBusy?'<div class="bulle ia"><span class="dots"><i></i><i></i><i></i></span></div>':'')
     :`<div class="vide"><div style="font-size:42px">🧑‍🏫</div><p style="margin:8px 0 14px">Pose une question à ton prof IA${doc?` sur <b>${esc(doc.name)}</b>`:''}.<br><span class="m" style="color:var(--mute)">Il explique simplement, avec des exemples.</span></p><div class="chips" style="justify-content:center">${PROF_IDEES.map(i=>`<button data-profidee="${esc(i)}">${esc(i)}</button>`).join('')}</div></div>`}</div>
   <form class="f prof-f" data-f="prof"><textarea name="q" rows="1" placeholder="Ta question…" required ${profBusy?'disabled':''}></textarea><button ${profBusy?'disabled':''} aria-label="Envoyer">➤</button></form>
   <p class="m" style="color:var(--mute);font-size:12px;margin:8px 0 0">L'IA peut se tromper : vérifie dans ton cours en cas de doute. 40 questions par jour.</p></div>`};
const profEnvoyer=async question=>{
  if(profBusy||!question.trim())return;
  const hist=[...profMsgs(),{role:'user',content:question.trim()}];S.raw('profChat',hist);profBusy=true;render();scrollChat();
  try{let texte='',titre='';
    if(profDoc){const m=S.get('pdfmeta',[]).find(p=>p.id===profDoc);titre=m?m.name.replace(/\.pdf$/i,''):'';
      try{texte=await texteDe(profDoc)}catch(e){toast('Impossible de lire ce PDF : je réponds sans le cours')}}
    const {data:{session}}=await sb.auth.getSession();
    const r=await fetch(apiBase()+'/api/prof',{method:'POST',headers:{Authorization:'Bearer '+session.access_token,'Content-Type':'application/json'},body:JSON.stringify({texte,titre,historique:hist.slice(-8)})});
    const d=await r.json().catch(()=>({}));
    if(!r.ok){toast(d.erreur||'Erreur '+r.status);S.raw('profChat',hist.slice(0,-1));return}
    S.raw('profChat',[...hist,{role:'assistant',content:d.reponse}].slice(-30));
  }catch(e){toast('Pas de réseau : le prof IA a besoin d\'Internet');S.raw('profChat',hist.slice(0,-1))}
  finally{profBusy=false;render();scrollChat()}};
const scrollChat=()=>{const c=$('#chat');if(c)c.scrollTop=c.scrollHeight};

/* ---------- Plan de révision automatique ---------- */
const debutJour=()=>{const d=new Date();d.setHours(0,0,0,0);return d.getTime()};
const planDuJour=()=>{
  const auj=isoDay(new Date()),t0=debutJour();
  const ds=S.get('devoirs',[]).filter(x=>x.type==='DS'&&!x.done&&daysTo(x.date)>=0&&daysTo(x.date)<=14).sort((a,b)=>a.date.localeCompare(b.date)).slice(0,2);
  return ds.map(x=>{const m=normMod(x.module)||'',taches=[];
    const cartes=S.get('cards',[]).filter(c=>m&&normMod(c.module)===m);
    if(cartes.length)taches.push({t:`Revoir tes ${cartes.length} flashcards`,fait:cartes.some(c=>(c.last||0)>=t0),go:`fc:${m}`});
    const qz=quizs().find(q=>m&&normMod(q.module)===m),pdf=S.get('pdfmeta',[]).find(p=>m&&normMod(p.module)===m);
    if(qz)taches.push({t:`Refaire le quiz « ${qz.titre} »`,fait:qz.essais.some(e=>e.date===auj),go:`qz:${qz.id}`});
    else if(pdf)taches.push({t:'Générer un quiz sur ton cours',fait:false,go:`qp:${pdf.id}`});
    const min=sessions().filter(s=>s.date===auj&&(!m||s.mod===m)).reduce((a,s)=>a+s.min,0),cible=daysTo(x.date)<=3?50:25;
    taches.push({t:`${cible} min de concentration${m?' sur '+nomCourt(m):''}${min?` (${min} min faites)`:''}`,fait:min>=cible,go:`pm:${m}`});
    if(daysTo(x.date)<=3&&pdf)taches.push({t:'Poser tes questions au Prof IA',fait:false,go:`pr:${pdf.id}`});
    return {ds:x,m,taches}})};
const planCard=()=>{const p=planDuJour();if(!p.length)return '';
  const tout=p.flatMap(x=>x.taches),faits=tout.filter(t=>t.fait).length;
  const quand=n=>n===0?'aujourd\'hui':n===1?'demain':`dans ${n} jours`;
  return `<div class="card plan" style="margin-bottom:16px"><div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px"><h2 style="margin:0">📅 Ton plan du jour</h2><b style="font-family:var(--mono);color:${faits===tout.length?'var(--acc)':'var(--mute)'}">${faits}/${tout.length}</b></div>
   <div class="bar" style="margin:10px 0 4px"><i style="width:${tout.length?faits/tout.length*100:0}%"></i></div>
   ${p.map(x=>`<p class="m" style="margin:14px 0 6px;color:${daysTo(x.ds.date)<=3?'var(--warn)':'var(--cy)'}">${esc(x.ds.titre||'DS')}${x.m&&!norm(x.ds.titre||'').includes(norm(nomCourt(x.m)))?' · '+esc(nomCourt(x.m)):''} — ${quand(daysTo(x.ds.date))}</p>
     ${x.taches.map(t=>`<div class="tache ${t.fait?'ok':''}"><span class="coche">${t.fait?'✓':''}</span><span class="t">${esc(t.t)}</span>${t.fait?'':`<button class="ghost" data-plan="${esc(t.go)}">Go</button>`}</div>`).join('')}`).join('')}
   ${faits===tout.length?'<p class="m" style="margin:12px 0 0;color:var(--acc)">Tout est fait pour aujourd\'hui, bravo 🔥</p>':''}</div>`};

/* ---------- Bibliothèque de la classe ---------- */
let guideVue='moi';
const biblio=()=>S.get('biblioCache',[]);
const chargerBiblio=async()=>{if(!sb||!sbUser)return;
  const {data,error}=await sb.from('biblio').select('id,auteur,auteur_nom,module,titre,description,chemin,taille,statut,created_at').order('created_at',{ascending:false});
  if(error){toast('Bibliothèque indisponible');return}
  const avant=JSON.stringify(biblio());S.raw('biblioCache',data);if(JSON.stringify(data)!==avant&&revTab==='pdf'&&guideVue==='classe')render()};
const biblioView=()=>{const meta=S.get('pdfmeta',[]),l=biblio(),ok=l.filter(d=>d.statut==='ok'),miens=l.filter(d=>d.auteur===sbUser?.id);
  const mods=[...new Set(ok.map(d=>d.module||'Autre'))].sort();
  return `<div class="card" style="margin-bottom:16px"><h2>📚 Bibliothèque de la classe</h2>
   ${ok.length?mods.map(m=>`<p class="m" style="margin:14px 0 4px;color:var(--cy);font-family:var(--mono)">${esc(m)}</p>`+ok.filter(d=>(d.module||'Autre')===m).map(d=>`<div class="row"><span class="t">${esc(d.titre)}<div class="m">par ${esc(d.auteur_nom||'un élève')} · ${(d.taille/1048576).toFixed(1).replace('.',',')} Mo${d.description?' · '+esc(d.description):''}</div></span><button class="ghost" style="flex:none" data-bopen="${esc(d.id)}">Ouvrir</button><button class="ghost" style="flex:none" data-bsave="${esc(d.id)}" title="Ajouter à mes guides">＋</button></div>`).join('')).join('')
   :'<p class="empty">La bibliothèque est encore vide : sois le premier à partager un cours 🙌</p>'}</div>
  <div class="card" style="margin-bottom:16px"><h2>Partager un de mes guides</h2>
   ${meta.length?`<form class="f" data-f="bpartage" style="grid-template-columns:1fr"><select name="id" required>${meta.map(p=>`<option value="${esc(p.id)}">${esc(p.module)} · ${esc(p.name)}</option>`).join('')}</select>
    <input name="titre" maxlength="80" placeholder="Titre (ex : Fiche bilan + exercices corrigés)" required><input name="description" maxlength="120" placeholder="Petite description (facultatif)">
    <button>Envoyer à l'admin</button></form><p class="m" style="color:var(--mute);font-size:13px;margin:0">L'admin vérifie chaque document avant de le publier. Partage seulement tes cours ou fiches de révision, pas de documents personnels.</p>`
   :'<p class="empty">Dépose d\'abord un guide dans « Mes guides ».</p>'}</div>
  ${miens.length?`<div class="card"><h2>Mes partages</h2>${miens.map(d=>`<div class="row"><span class="t">${esc(d.titre)}<div class="m">${esc(d.module||'')}</div></span><span class="tag ${d.statut==='ok'?'':'cy'}">${d.statut==='ok'?'✓ publié':'⏳ en attente'}</span></div>`).join('')}</div>`:''}`};
const ouvrirBlob=async(nom,blob)=>{$('#mtitle').textContent=nom;const box=$('#pages');box.innerHTML='<p class="empty">Ouverture…</p>';$('#modal').classList.add('on');
  try{pdfjsLib.GlobalWorkerOptions.workerSrc='https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    const doc=await pdfjsLib.getDocument({data:await blob.arrayBuffer()}).promise;box.innerHTML='';
    for(let i=1;i<=doc.numPages;i++){const pg=await doc.getPage(i),vp=pg.getViewport({scale:1.6}),cv=document.createElement('canvas');cv.width=vp.width;cv.height=vp.height;box.appendChild(cv);await pg.render({canvasContext:cv.getContext('2d'),viewport:vp}).promise}
  }catch(e){box.innerHTML='<p class="ko">Impossible d\'afficher ce PDF ici.</p>'}};
const telechargerBiblio=async id=>{const d=biblio().find(x=>x.id===id);if(!d)return null;toast('Téléchargement…');
  const {data,error}=await sb.storage.from('biblio').download(d.chemin);if(error){toast('Téléchargement impossible');return null}return {d,blob:data}};

/* ---------- Admin : modération de la bibliothèque ---------- */
AV.biblio=()=>{const l=adm?.biblio||[],att=l.filter(d=>d.statut!=='ok'),ok=l.filter(d=>d.statut==='ok');
  const ligne=(d,boutons)=>`<div class="row"><span class="t">${esc(d.titre)}<div class="m">${esc(d.module||'?')} · par ${esc(d.auteur_nom||'?')} (${esc(emailDe(d.auteur))}) · ${(d.taille/1048576).toFixed(1).replace('.',',')} Mo · ${quand(d.created_at)}</div>${d.description?`<div class="m" style="margin-top:4px">${esc(d.description)}</div>`:''}<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">${boutons}</div></span></div>`;
  return `${enteteAdmin('<b>Bibliothèque</b> 📚','Vérifie les documents partagés avant de les publier')}${attente()}
  ${adm?`<div class="card" style="margin-bottom:16px"><h2>En attente (${att.length})</h2>${att.map(d=>ligne(d,`<button class="ghost" data-bapercu="${esc(d.id)}">👁 Aperçu</button><button data-bvalider="${esc(d.id)}">✓ Publier</button><button class="ghost" data-bretirer="${esc(d.id)}" style="color:var(--bad)">✗ Refuser</button>`)).join('')||'<p class="empty">Rien à vérifier 👌</p>'}</div>
   <div class="card"><h2>Publiés (${ok.length})</h2>${ok.map(d=>ligne(d,`<button class="ghost" data-bapercu="${esc(d.id)}">👁 Aperçu</button><button class="ghost" data-bretirer="${esc(d.id)}" style="color:var(--bad)">Retirer</button>`)).join('')||'<p class="empty">Aucun document publié.</p>'}</div>`:''}`};

/* ---------- PDF ---------- */
const listPdf=async()=>{
  let l;try{l=await tx('readonly',s=>s.getAll())}catch(e){l=memPdf}
  // Les PDF déposés avant la synchro n'ont pas de fiche : on la crée
  const meta=S.get('pdfmeta',[]);let add=l.filter(p=>!meta.some(m=>m.id===p.id)).map(p=>({id:p.id,module:p.module,name:p.name,size:p.size,cloud:false}));
  if(add.length){S.set('pdfmeta',[...meta,...add]);if(sbUser)uploadPendingPdfs()}
  const all=S.get('pdfmeta',[]),here=new Set(l.map(p=>p.id));
  const el=$('#pdflist');if(!el)return;
  const mods=[...new Set(all.map(p=>p.module))].sort();
  el.innerHTML=mods.map(m=>`<h2 style="margin-top:14px">${esc(m)}</h2>`+all.filter(p=>p.module===m).map(p=>`<div class="row"><span class="t">${esc(p.name)}<div class="m">${(p.size/1048576).toFixed(1).replace('.',',')} Mo${p.cloud?' · ☁ dans le cloud':''}${here.has(p.id)?'':' · à télécharger'}</div></span><button class="ghost" data-open="${esc(p.id)}">Ouvrir</button><button class="x" data-dpdf="${esc(p.id)}" aria-label="Supprimer">×</button></div>`).join('')).join('')||'<p class="empty">Dépose ton premier guide.</p>';
};
const openPdf=async id=>{
  const p=await chargerPdf(id);
  if(!p){toast('Connecte-toi pour récupérer ce guide');return}
  ouvrirBlob(p.name,p.blob)};
$('#mclose').onclick=()=>{$('#modal').classList.remove('on');$('#pages').innerHTML=''};

/* ---------- Événements ---------- */
document.addEventListener('submit',async e=>{
  const f=e.target,k=f.dataset.f;if(!k)return;e.preventDefault();const d=Object.fromEntries(new FormData(f));
  if(k==='trajet'){S.set('trajet',{de:d.de.trim(),vers:d.vers.trim(),marge:+d.marge||0});trajetRes={};toast('Itinéraire enregistré ✓');return render()}
  if(k==='ical'){const u=d.url.trim().replace(/^webcal:\/\//i,'https://');if(!/^https:\/\/\S+$/i.test(u)){toast('Le lien doit commencer par https:// ou webcal://');return}
    if(u!==S.get('ical','')){S.raw('edtf',{});S.raw('edtMaj',null)}S.set('ical',u);toast('Lien enregistré ✓');render();return loadEdt(true)}
  if(k==='profil'){S.set('profil',{prenom:d.prenom.trim(),groupe:d.groupe.trim()});toast('Profil enregistré ✓');return render()}
  if(k==='login'||k==='signup'){if(!sb){toast('Connexion en cours de chargement, réessaie dans 2 s');return}
    if(k==='signup'&&d.pw!==d.pw2){toast('Les deux mots de passe sont différents');return}
    if(k==='signup'&&d.pw.length<10){toast('Mot de passe : 10 caractères minimum');return}
    const b=f.querySelector('button:not([type=button])');b.disabled=true;b.textContent='Patiente…';
    await login(d.email.trim(),d.pw,k==='signup',(d.prenom||'').trim(),(d.code||'').trim());if(b.isConnected){b.disabled=false;b.textContent=k==='signup'?'Créer mon compte':'Se connecter'}return}
  if(k==='reset'){const {error}=await sb.auth.resetPasswordForEmail(d.email.trim(),{redirectTo:location.origin+location.pathname});toast(error?'Erreur : '+error.message:'Si ce compte existe, un e-mail est parti ✉');return}
  if(k==='mfacode'){const b=f.querySelector('button');b.disabled=true;
    const {error}=await sb.auth.mfa.challengeAndVerify({factorId:mfa.facteur,code:d.code.trim()});
    if(error){b.disabled=false;toast(/invalid|expired/i.test(error.message)?'Code incorrect ou expiré : réessaie':'Erreur : '+error.message);return}
    mfa={requis:false,facteur:null};mfaEtat={charge:true,actif:true,enroll:null,busy:false};return apresConnexion('Connecté ✓')}
  if(k==='mfaactiver'){const e=mfaEtat.enroll;if(!e)return;
    const {error}=await sb.auth.mfa.challengeAndVerify({factorId:e.id,code:d.code.trim()});
    if(error){toast('Code incorrect : vérifie l\'heure de ton téléphone et réessaie');return}
    mfaEtat={charge:true,actif:true,enroll:null,busy:false};toast('Double authentification activée ✓');
    if(isAdmin==='mfa')return checkAdmin();return render()}
  if(k==='newpw'){if(await changerMdp(d.pw,d.pw2)){recovery=false;history.replaceState(null,'',location.pathname);render()}return}
  if(k==='chpw'){if(await changerMdp(d.pw,d.pw2))f.reset();return}
  if(k==='codeclasse'){if(await actionAdmin('/api/admin/inscription',{ouvert:true,code:d.code.trim().toUpperCase()},'Inscriptions ouvertes avec ce code ✓'))render();return}
  if(k==='annonce'){if(await actionAdmin('/api/admin/annonce',{titre:d.titre,texte:d.texte,email:d.email||null},r=>`Annonce envoyée ✓ (${r.notifies} notif${r.notifies>1?'s':''})`))f.reset();return}
  if(k==='info'){if(await actionAdmin('/api/admin/info',{date:d.date,debut:d.debut,texte:d.texte,notif:!!d.notif},r=>`Info publiée ✓${d.notif?` (${r.notifies} notif${r.notifies>1?'s':''})`:''}`))f.reset();return}
  if(k==='adminreset'){const {ok,d:r}=await appelAdmin('/api/admin/reset',{email:d.email.trim(),password:d.pw});toast(ok?'Mot de passe provisoire enregistré ✓':'Erreur : '+(r.erreur||'refusé'));if(ok)f.reset();return}
  if(k==='ip')return calcIp(d.ip);
  if(k==='conv')return conv(d.v,+d.b);
  if(k==='vlsm')return calcVlsm(d.base,d.list);
  if(k==='ipv6')return calcV6(d.a);
  if(k==='seuil'){S.set('absSeuil',+d.s||0);toast('Seuil enregistré ✓');return render()}
  if(k==='sim'){
    const mod=MODS.find(x=>x[0]===d.mod),co=mod[3][d.ue],o=+d.obj||10,pn=+d.poids||1,out=$('#simres');
    if(!co){out.innerHTML=`<p class="ko" style="margin:8px 0 0">${mod[1]} ne compte pas dans ${UES[d.ue]}.</p>`;return}
    const oth=ueAvg(d.ue,mod[0]),l=notesList().filter(n=>n.mod===mod[0]);
    const P=l.reduce((a,n)=>a+ +n.poids,0),NP=l.reduce((a,n)=>a+n.note*n.poids,0);
    const M=(o*(oth.c+co)-oth.s)/co;          // moyenne qu'il faut dans la matière
    const need=(M*(P+pn)-NP)/pn;              // note qu'il faut à la prochaine éval
    out.innerHTML=`<div class="big" style="font-size:44px;margin-top:6px">${need<=0?'0':need>20?'&gt;20':fx(need)}<small> /20</small></div><p style="margin:6px 0 0" class="${need>20?'ko':'ok'}">${need<=0?'Objectif déjà atteint, même avec 0 💪':need>20?'Pas atteignable avec cette seule éval : il faudra compenser dans d\'autres matières.':`Note minimale en ${mod[1]} pour viser ${o}/20 en ${UES[d.ue]}.`}</p><p class="m" style="color:var(--mute);font-size:13px;margin:6px 0 0">Calcul sur les matières déjà notées (${oth.c+co} de coef). Le résultat bougera quand d'autres notes arriveront.</p>`;return}
  if(k==='pdf'){const file=f.file.files[0];if(!file)return;const p={id:uid(),module:d.module.trim(),name:file.name,size:file.size,blob:file};
    try{await tx('readwrite',s=>s.put(p))}catch(err){memPdf.push(p)}
    S.set('pdfmeta',[...S.get('pdfmeta',[]),{id:p.id,module:p.module,name:p.name,size:p.size,cloud:false}]);
    toast('Guide déposé ✓');f.reset();await uploadPendingPdfs();return listPdf()}
  if(k==='notes'){d.note=+d.note;d.poids=+d.poids||1;d.module=d.mod;d.date=editing&&editing.k==='notes'?noteDate(notesList().find(x=>x.id===editing.id)||{}):isoDay(new Date())}
  if(k==='qpdf'){const m=S.get('pdfmeta',[]).find(x=>x.id===d.id);if(!m)return;
    let t=quizTexte.id===d.id?quizTexte.t:'';
    if(!t){toast('Lecture du PDF…');const p=await chargerPdf(d.id);if(!p){toast('Connecte-toi pour récupérer ce guide');return}
      try{t=await textePdf(p.blob)}catch(err){toast('Impossible de lire ce PDF');return}}
    const parties=Math.max(1,Math.ceil(t.length/PARTIE)),n=quizTexte.id===d.id&&quizTexte.parties===parties?quizTexte.n%parties+1:1;
    quizTexte={id:d.id,t,parties,n};
    if(t.length<300){toast('Ce PDF n\'a presque pas de texte (scan ?) : colle plutôt le cours');return}
    return genererQuiz(t.slice((n-1)*PARTIE,n*PARTIE),m.name.replace(/\.pdf$/i,'')+(parties>1?` (partie ${n}/${parties})`:''),m.module,+d.nb)}
  if(k==='qtexte')return genererQuiz(d.texte,d.titre.trim(),normMod(d.module)||d.module.trim(),+d.nb);
  if(k==='qcartes')return quizCartes(d.module);
  if(k==='prof'){f.reset();return profEnvoyer(d.q)}
  if(k==='bpartage'){const m=S.get('pdfmeta',[]).find(x=>x.id===d.id);if(!m)return;
    const p=await chargerPdf(d.id);if(!p){toast('Guide introuvable');return}
    if(p.blob.size>15*1048576){toast('Fichier trop lourd (15 Mo max)');return}
    const b=f.querySelector('button');b.disabled=true;b.textContent='Envoi…';
    const chemin=`${sbUser.id}/${uid()}.pdf`;
    const up=await sb.storage.from('biblio').upload(chemin,p.blob,{contentType:'application/pdf'});
    if(up.error){toast('Envoi impossible : '+up.error.message);b.disabled=false;b.textContent='Envoyer à l\'admin';return}
    const {error}=await sb.from('biblio').insert({auteur:sbUser.id,auteur_nom:profil().prenom||'Un élève',module:normMod(m.module)||m.module,titre:d.titre.trim(),description:(d.description||'').trim(),chemin,taille:p.blob.size});
    if(error){await sb.storage.from('biblio').remove([chemin]);toast('Envoi impossible : '+error.message);b.disabled=false;b.textContent='Envoyer à l\'admin';return}
    toast('Envoyé ✓ L\'admin va le vérifier');return chargerBiblio().then(render)}
  if(k==='objectifs'){const o={};for(const u of Object.keys(UES))o[u]=Math.min(20,Math.max(0,+d[u]||10));S.set('objectifs',o);toast('Objectifs enregistrés ✓');return render()}
  if(k==='abs'){d.duree=+d.duree;d.justif=d.justif==='on'}
  if(k==='cards'){d.box=1;d.due=isoDay(new Date());fcMod=d.module.trim()}
  if(editing&&editing.k===k){S.set(k,S.get(k,[]).map(x=>x.id===editing.id?{...(k==='notes'?{}:x),...d,id:x.id}:x));editing=null;delete prefill[k];toast('Modifié ✓');return render()}
  d.id=uid();const l=S.get(k,[]);l.push(d);S.set(k,l);delete prefill[k];toast('Ajouté ✓');render();
});
document.addEventListener('click',async e=>{
  if(e.target.id==='sheet'){$('#sheet').classList.remove('on');return}
  {const cc=e.target.closest('[data-cday]');if(cc&&!e.target.closest('button')){openCours(cc.dataset.cday,+cc.dataset.ci);return}}
  const au=e.target.closest('[data-auth]');if(au){e.preventDefault();oubli=au.dataset.auth==='connexion'?false:au.dataset.auth;return render()}
  if(e.target.closest('[data-goabs]'))notesTab='abs';
  if(e.target.closest('[data-gofc]')){revTab='fc';fcAll=false}
  const t=e.target.closest('button,[data-flip],input[type=checkbox]');if(!t)return;
  if(t.dataset.et){etudesTab=t.dataset.et;if(location.hash!=='#etudes')location.hash='#etudes';return render()}
  if(t.dataset.trm){trajetMode=t.dataset.trm;return redrawTrajet()}
  if(t.dataset.qsrc){quizSrc=t.dataset.qsrc;return render()}
  if(t.dataset.profidee)return profEnvoyer(t.dataset.profidee);
  if(t.dataset.profnew!==undefined){S.raw('profChat',[]);return render()}
  if(t.dataset.gv){guideVue=t.dataset.gv;if(guideVue==='classe')chargerBiblio();return render()}
  if(t.dataset.bopen){const r=await telechargerBiblio(t.dataset.bopen);if(r)ouvrirBlob(r.d.titre,r.blob);return}
  if(t.dataset.bsave){const r=await telechargerBiblio(t.dataset.bsave);if(!r)return;
    const p={id:uid(),module:r.d.module||'Autre',name:r.d.titre+'.pdf',size:r.blob.size,blob:r.blob};
    try{await tx('readwrite',s=>s.put(p))}catch(err){memPdf.push(p)}
    S.set('pdfmeta',[...S.get('pdfmeta',[]),{id:p.id,module:p.module,name:p.name,size:p.size,cloud:false}]);if(sbUser)uploadPendingPdfs();
    toast('Ajouté à tes guides ✓');return}
  if(t.dataset.plan){const [k,v]=[t.dataset.plan.slice(0,2),t.dataset.plan.slice(3)];
    if(k==='fc'){fcMod=v;fcAll=true;revTab='fc'}
    if(k==='qz')return lancerQuiz(v);
    if(k==='qp'){quizSrc='pdf';revTab='quiz'}
    if(k==='pm'){S.raw('pomoCfg',{...pomoCfg(),mod:v||pomoCfg().mod});revTab='timer'}
    if(k==='pr'){profDoc=v;S.raw('profDoc',v);revTab='prof'}
    location.hash='#revisions';return render()}
  if(t.dataset.bapercu){const {ok,d}=await appelAdmin('/api/admin/biblio/apercu',{id:t.dataset.bapercu});if(ok)window.open(d.url,'_blank');else toast('Erreur : '+(d.erreur||'refusé'));return}
  if(t.dataset.bvalider)return actionAdmin('/api/admin/biblio/valider',{id:t.dataset.bvalider},'Publié ✓ (l\'auteur est prévenu)');
  if(t.dataset.bretirer){if(confirm('Supprimer ce document de la bibliothèque ?'))return actionAdmin('/api/admin/biblio/retirer',{id:t.dataset.bretirer},'Document supprimé');return}
  if(t.dataset.qgo)return lancerQuiz(t.dataset.qgo);
  if(t.dataset.qdel){if(confirm('Supprimer ce quiz ?')){S.set('quiz',quizs().filter(x=>x.id!==t.dataset.qdel));render()}return}
  if(t.dataset.qrep!==undefined&&quizRun){quizRun.rep[quizRun.i]=+t.dataset.qrep;return render()}
  if(t.dataset.qnext!==undefined&&quizRun){quizRun.i++;const q=quizs().find(x=>x.id===quizRun.id);
    if(q&&quizRun.i>=q.questions.length){const score=quizRun.rep.filter((r,i)=>r===q.questions[i].bonne).length;
      S.set('quiz',quizs().map(x=>x.id===q.id?{...x,essais:[...x.essais,{date:isoDay(new Date()),score,total:q.questions.length}].slice(-20)}:x))}
    render();return scrollTo(0,0)}
  if(t.dataset.qquit!==undefined){quizRun=null;return render()}
  if(t.dataset.qcards!==undefined&&quizRun){const q=quizs().find(x=>x.id===quizRun.id),c=S.get('cards',[]);
    const nv=q.questions.filter((x,i)=>quizRun.rep[i]!==x.bonne&&!c.some(k=>k.q===x.q)).map(x=>({id:uid(),module:q.module,q:x.q,r:x.choix[x.bonne]+' — '+x.explication,box:1,due:isoDay(new Date())}));
    S.set('cards',[...c,...nv]);toast(`${nv.length} flashcard${nv.length>1?'s':''} ajoutée${nv.length>1?'s':''} ✓`);t.disabled=true;return}
  if(t.dataset.adel&&confirm('Supprimer cette annonce ?'))return actionAdmin('/api/admin/annonce/suppr',{id:t.dataset.adel},'Annonce supprimée');
  if(t.dataset.idel&&confirm('Supprimer cette info ?'))return actionAdmin('/api/admin/info/suppr',{id:t.dataset.idel},'Info supprimée');
  if(t.dataset.diag!==undefined){const {ok,d}=await appelAdmin('/api/diag');if(ok){diag=d;render()}else toast('Erreur : '+(d.erreur||'refusé'));return}
  if(t.dataset.fermerinscr!==undefined){if(confirm('Fermer les inscriptions ? Plus personne ne pourra créer de compte (les comptes existants marchent toujours).'))return actionAdmin('/api/admin/inscription',{ouvert:false},'Inscriptions fermées');return}
  if(t.dataset.mfareset){if(confirm(`Effacer la double authentification de ${t.dataset.mfareset} ? Vérifie d'abord que c'est bien la personne qui te le demande. Elle pourra se connecter avec son seul mot de passe, puis la réactiver.`))return actionAdmin('/api/admin/mfa-reset',{email:t.dataset.mfareset},'Double authentification réinitialisée ✓');return}
  if(t.dataset.ban){const on=t.dataset.actif==='1';if(confirm(`${on?'Réactiver':'Désactiver'} ${t.dataset.ban} ?`))return actionAdmin('/api/admin/compte',{email:t.dataset.ban,actif:on},on?'Compte réactivé ✓':'Compte désactivé');return}
  if(t.dataset.annlu!==undefined){S.set('annLu',annonces()[0].created_at);majBadge();return render()}
  if(t.dataset.preset){const [tr,pa]=t.dataset.preset.split('-').map(Number);S.raw('pomoCfg',{...pomoCfg(),travail:tr,pause:pa});return render()}
  if(t.dataset.pomo){const a=t.dataset.pomo,p=pomo(),c=pomoCfg(),now=Date.now();
    if(a==='start'){try{audioCtx=audioCtx||new (window.AudioContext||window.webkitAudioContext)();audioCtx.resume()}catch(err){}S.raw('pomo',{phase:'travail',fin:now+c.travail*60000,total:c.travail*60000,pauseReste:null})}
    if(a==='pause'&&p)S.raw('pomo',{...p,pauseReste:p.fin-now});
    if(a==='resume'&&p)S.raw('pomo',{...p,fin:now+p.pauseReste,pauseReste:null});
    if(a==='stop'&&p){if(p.phase==='travail')logSession(Math.floor((p.total-(p.pauseReste!=null?p.pauseReste:p.fin-now))/60000));S.raw('pomo',null)}
    return render()}
  if(t.dataset.pushon!==undefined)return enablePush();
  if(t.dataset.pushoff!==undefined)return disablePush();
  if(t.dataset.pushtest!==undefined)return testPush();
  if(t.dataset.pref){S.set('notifPrefs',{cours:true,ds:true,dev:true,...S.get('notifPrefs',{}),[t.dataset.pref]:t.checked});return}
  if(t.dataset.syncnow!==undefined)return syncNow();
  if(t.dataset.logout!==undefined)return deconnexion(false);
  if(t.dataset.logoutall!==undefined){if(confirm('Te déconnecter de TOUS tes appareils (téléphone, PC…) ? Il faudra te reconnecter partout.'))return deconnexion(true);return}
  if(t.dataset.goto){location.hash='#'+t.dataset.goto;return}
  if(t.dataset.mfa){const a=t.dataset.mfa;
    if(a==='on'){mfaEtat.busy=true;render();
      try{const {data:l}=await sb.auth.mfa.listFactors();     // on efface d'abord les essais d'activation abandonnés
        for(const x of ((l&&l.all)||[]).filter(x=>x.factor_type==='totp'&&x.status!=='verified'))await sb.auth.mfa.unenroll({factorId:x.id});
        const {data,error}=await sb.auth.mfa.enroll({factorType:'totp',friendlyName:'App BUT GEA'});
        if(error)throw error;mfaEtat.enroll={id:data.id,qr:data.totp.qr_code,secret:data.totp.secret}}
      catch(err){toast('Erreur : '+(err.message||err))}
      mfaEtat.busy=false;return render()}
    if(a==='annuler'){const e=mfaEtat.enroll;mfaEtat.enroll=null;if(e)try{await sb.auth.mfa.unenroll({factorId:e.id})}catch(err){}return render()}
    if(a==='off'){if(!confirm(isAdmin?'Désactiver la double authentification ? Le panneau admin sera bloqué tant qu\'elle n\'est pas réactivée.':'Désactiver la double authentification ? Ton compte ne sera plus protégé que par le mot de passe.'))return;
      try{const {data:l}=await sb.auth.mfa.listFactors();for(const x of ((l&&l.totp)||[]))await sb.auth.mfa.unenroll({factorId:x.id});await sb.auth.refreshSession();mfaEtat.actif=false;toast('Double authentification désactivée')}
      catch(err){toast('Erreur : '+(err.message||err))}
      if(isAdmin)return checkAdmin();return render()}}
  if(t.dataset.sync!==undefined){if(!S.get('ical','')){location.hash='#moi';return toast('Ajoute d\'abord ton lien iCal')}return loadEdt(true)}
  if(t.dataset.unical!==undefined){if(confirm('Retirer ton lien d\'emploi du temps de l\'app ?')){S.set('ical','');S.raw('edtf',{});S.raw('edtMaj',null);render()}return}
  if(t.dataset.theme){S.raw('theme',t.dataset.theme);appliquerTheme();return render()}
  if(t.dataset.mode){edtMode=t.dataset.mode;return render()}
  if(t.dataset.day){edtDay=t.dataset.day;edtMode='jour';return render()}
  if(t.dataset.shift){edtDay=addD(edtDay||firstDay(),+t.dataset.shift);return render()}
  if(t.dataset.today!==undefined){edtDay=firstDay();return render()}
  if(t.dataset.del){const k=t.dataset.del,l=S.get(k,[]),i=l.findIndex(x=>x.id===t.dataset.id);if(i<0)return;
    lastDel={k,item:l[i],i};l.splice(i,1);if(editing&&editing.id===t.dataset.id)editing=null;S.set(k,l);showUndo('Supprimé');return render()}
  if(t.dataset.undo!==undefined){if(lastDel){const l=S.get(lastDel.k,[]);l.splice(lastDel.i,0,lastDel.item);S.set(lastDel.k,l);lastDel=null;toast('Restauré ✓');render()}$('#undo').classList.remove('on');return}
  if(t.dataset.edit){editing={k:t.dataset.edit,id:t.dataset.id};render();try{scrollTo({top:0,behavior:'smooth'})}catch(err){}return}
  if(t.dataset.cancel!==undefined){editing=null;prefill={};return render()}
  if(t.dataset.close!==undefined){$('#sheet').classList.remove('on');return}
  if(t.dataset.adddev!==undefined){prefill.devoirs={module:sheetC.code||sheetC.titre,type:'Devoir',date:sheetC.date};editing=null;$('#sheet').classList.remove('on');location.hash='#devoirs';return render()}
  if(t.dataset.addnote!==undefined){prefill.notes={mod:normMod(sheetC.code)};editing=null;notesTab='notes';$('#sheet').classList.remove('on');location.hash='#notes';return render()}
  if(t.dataset.tog){S.set('devoirs',S.get('devoirs',[]).map(x=>x.id===t.dataset.tog?{...x,done:!x.done}:x));return render()}
  if(t.dataset.rt){revTab=t.dataset.rt;return render()}
  if(t.dataset.flip!==undefined){fcBack=!fcBack;return render()}
  if(t.dataset.grade)return gradeCard(+t.dataset.grade);
  if(t.dataset.fcall!==undefined){fcAll=!fcAll;fcBack=false;return render()}
  if(t.dataset.nt){notesTab=t.dataset.nt;return render()}
  if(t.dataset.net){netTab=t.dataset.net;netQ='';return render()}
  if(t.dataset.os){memoOS=t.dataset.os;return render()}
  if(t.dataset.just){S.set('abs',S.get('abs',[]).map(a=>a.id===t.dataset.just?{...a,justif:!a.justif}:a));return render()}
  if(t.dataset.copy){try{await navigator.clipboard.writeText(t.dataset.copy);toast('Copié ✓')}catch(err){toast('Copie impossible ici')}return}
  if(t.dataset.open)return openPdf(t.dataset.open);
  if(t.dataset.dpdf){const id=t.dataset.dpdf;try{await tx('readwrite',s=>s.delete(id))}catch(err){const i=memPdf.findIndex(x=>x.id===id);if(i>=0)memPdf.splice(i,1)}
    const m=S.get('pdfmeta',[]).find(x=>x.id===id);if(m?.cloud&&sbUser)sb.storage.from('guides').remove([pdfPath(id)]);
    S.set('pdfmeta',S.get('pdfmeta',[]).filter(x=>x.id!==id));toast('Supprimé');return listPdf()}
});
document.addEventListener('input',e=>{if(e.target.matches('[data-q]')){netQ=e.target.value;$('#qres').innerHTML=netTab==='ports'?portsList():memoList()}});
document.addEventListener('change',e=>{
  if(e.target.matches('[data-fm]')){fcMod=e.target.value;fcBack=false;render()}
  if(e.target.matches('[data-voirmdp]')){e.target.closest('form').querySelectorAll('input[name^=pw]').forEach(i=>i.type=e.target.checked?'text':'password');return}
  if(e.target.matches('[data-profdoc]')){profDoc=e.target.value;S.raw('profDoc',profDoc);S.raw('profChat',[]);return render()}
  if(e.target.matches('[data-pmod]')){S.raw('pomoCfg',{...pomoCfg(),mod:e.target.value});return}
});
render();
sbInit();
/* ---------- Mode hors ligne ---------- */
const netState=()=>{const off=navigator.onLine===false;const b=$('#offline');if(b)b.classList.toggle('on',off)};
addEventListener('offline',netState);
// Le réseau revient : la session se renouvelle d'abord, puis on resynchronise (syncNow → edtAuto)
addEventListener('online',()=>{netState();toast('De retour en ligne ✓');if(sb)sb.auth.getSession().then(()=>{syncNow();chargerAnnonces()}).catch(()=>{})});  // syncNow → edtAuto
netState();
// On installe le service worker (seulement sur un vrai site en https, ex : GitHub Pages)
if('serviceWorker' in navigator&&location.protocol==='https:'&&!/claude/.test(location.hostname)){
  navigator.serviceWorker.register('sw.js').then(checkPush).catch(()=>{});
}
/* Au démarrage, l'EDT se rafraîchit après la 1re synchro (syncNow → edtAuto) */
}
