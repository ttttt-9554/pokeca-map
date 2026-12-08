
(() => {
  'use strict';

  const KEY = 'pokeca-reports-v1';
  const STORE_KEY = 'pokeca-tochigi-stores-v05'; // 既存データを保持
  const $ = id => document.getElementById(id);

  const SUPABASE_URL = 'https://aypcmtlaaygmiexboypk.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_C0YESv-nDjR7PvAoMPscQg_uznt6foN';
  const SHARED_TABLE = 'shared_reports';
  let supabaseClient = null;
  let authUser = null;
  // Discord OAuth alone is not an approved application login. A verified
  // Discord server role is also required before authUser becomes available.
  let discordRoleAuthPending=false,discordRoleAuthError='';
  let discordRoleAuthGeneration=0,discordRoleVerifiedToken='';
  let discordRoleVerification=null;
  // When "↻ 更新" reloads a protected tab, defer restoring it until the
  // saved Discord session is approved. Never bounce the user to Login just
  // because authentication is still initializing on a fast iPhone reload.
  let restoreTabAfterAuth = '';

  // Supabase > Authentication > Users に表示される自分の User UID を設定
  // 指定したUIDでログインしたときだけ開発タブを表示します。
  const DEVELOPER_USER_ID = '0ba965da-445b-4055-8d8d-ead585fa0d09';

  function isDeveloper() {
    return !!authUser && authUser.id === DEVELOPER_USER_ID;
  }

  function updateDeveloperTab() {
    const button = document.querySelector('nav button[data-tab="dev"]');
    const view = $('devView');
    const allowed = isDeveloper();
    if (button) button.hidden = !allowed;
    if (view) view.hidden = !allowed;
    if (!allowed && view?.classList.contains('active')) switchTab('map');
  }

  let sharedReports = [];
  let sharedChannel = null;
  let sharedEditId = null;
  let reports = [];
  let stores = [];
  let packs = [];
  let decks = [];
  let cloudProducts = [];
  let cloudProductAliases = [];
  let cloudProductIndex = new Map();
  let cloudProductById = new Map();
  let lotteryMasterTerms = [];
  let cloudStores = [];
  let mapSelectedProducts = []; // {name, category}
  let editId = null;
  let map = null;
  let markers = null;

  // 候補から選んだ商品の情報
  let selectedProduct = null;
  let selectedRegistrationProducts = [];
  let savingForm = false;

  const escape = value => String(value ?? '').replace(
    /[&<>"']/g,
    char => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[char])
  );

  function get(id) {
    const element = $(id);
    if (!element) {
      throw new Error(`HTML要素がありません: #${id}`);
    }
    return element;
  }

  function nowLocal() {
    const date = new Date();
    return new Date(
      date.getTime() - date.getTimezoneOffset() * 60000
    ).toISOString().slice(0, 16);
  }

  function validReport(r) {
    return r &&
      typeof r.id === 'string' &&
      typeof r.shop === 'string' &&
      typeof r.product === 'string' &&
      typeof r.foundAt === 'string' &&
      Number.isFinite(Number(r.lat)) &&
      Math.abs(Number(r.lat)) <= 90 &&
      Number.isFinite(Number(r.lng)) &&
      Math.abs(Number(r.lng)) <= 180;
  }

  function loadReports() {
    try {
      const data = JSON.parse(
        localStorage.getItem(KEY) || '[]'
      );
      if (Array.isArray(data)) {
        reports = data.filter(validReport).map(r => ({
          ...r,
          category: r.category === 'deck' ? 'deck' : 'pack'
        }));
      }
    } catch (error) {
      console.error('履歴読み込みエラー:', error);
    }
  }

  function saveReports() {
    localStorage.setItem(KEY, JSON.stringify(reports));
  }

  function allReports() { return [...reports, ...sharedReports]; }

  function fromShared(row) {
    return { id: String(row.id), ownerId: row.user_id, shared: true,
      shop: row.shop, product: row.product, category: row.category,
      foundAt: row.found_at ? new Date(new Date(row.found_at).getTime() - new Date(row.found_at).getTimezoneOffset()*60000).toISOString().slice(0,16) : '',
      status: row.status, memo: row.memo || '', lat: Number(row.lat), lng: Number(row.lng) };
  }


  // 友達限定のアプリ利用状況。Supabase RPC側で友達関係と公開許可を検証する。
  let friendPresenceTimer = null;
  let friendPresenceUserId = null;
  let friendPresencePublic = false;
  let friendPresenceBusy = false;
  function friendStatus(message) {
    const node = $('friendPresenceStatus');
    if (node) node.textContent = message;
  }
  function friendDisplayName() {
    const meta = authUser?.user_metadata || {};
    return String(meta.global_name || meta.globalName || meta.custom_claims?.global_name
      || meta.full_name || meta.name || meta.user_name || 'Discordユーザー').slice(0,80);
  }
  async function friendRpc(name, args = {}) {
    if (!supabaseClient || !authUser) throw new Error('Discordログインが必要です。');
    const {data,error} = await supabaseClient.rpc(name,args);
    if (error) throw error;
    return data;
  }
  async function friendPresenceHeartbeat() {
    if (!authUser || !friendPresencePublic || document.visibilityState === 'hidden') return;
    try { await friendRpc('friend_presence_heartbeat',{p_name:friendDisplayName()}); }
    catch (e) { friendStatus('オンライン更新に失敗しました: ' + e.message); }
  }
  function renderFriendList(rows) {
    const root = $('friendPresenceList');
    root.replaceChildren();
    if (!rows?.length) {
      const empty = document.createElement('p');
      empty.className = 'hint';
      empty.textContent = 'まだ友達がいません。招待コードを共有して追加してください。';
      root.append(empty);
      return;
    }
    rows.forEach(friend => {
      const item = document.createElement('div');
      item.className = 'friend-member';
      const name = document.createElement('strong');
      name.className = 'friend-member-name';
      name.textContent = friend.display_name || '友達';
      const state = document.createElement('span');
      state.className = 'friend-member-state';
      if (!friend.is_visible) {
        state.classList.add('private');
        state.textContent = '非公開';
      } else if (friend.is_online) {
        state.classList.add('online');
        state.textContent = '● オンライン';
      } else {
        state.classList.add('offline');
        state.textContent = '○ オフライン';
      }
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '解除';
      remove.setAttribute('aria-label',(friend.display_name || '友達')+'との友達登録を解除');
      remove.addEventListener('click',async () => {
        if (!confirm('この友達との接続を解除しますか？')) return;
        try {
          await friendRpc('friend_remove',{p_friend_id:friend.friend_id});
          await friendRefresh();
        } catch(e) { friendStatus('解除できませんでした: '+e.message); }
      });
      item.append(name,state,remove);
      root.append(item);
    });
  }
  async function friendRefresh() {
    if (!authUser || friendPresenceBusy) return;
    friendPresenceBusy = true;
    try {
      const data = await friendRpc('friend_list_status');
      renderFriendList(data || []);
      friendStatus('友達の状態を更新しました。オンライン判定は約3分以内の利用です。');
    } catch(e) { friendStatus('友達の情報を取得できません: '+e.message); }
    finally { friendPresenceBusy = false; }
  }
  async function friendPresenceAuthChanged() {
    const loggedIn = !!authUser && !!supabaseClient;
    $('friendPresenceSignedOut').hidden = loggedIn;
    $('friendPresenceSignedIn').hidden = !loggedIn;
    if (friendPresenceTimer) { clearInterval(friendPresenceTimer); friendPresenceTimer = null; }
    if (!loggedIn) {
      friendPresenceUserId = null;
      friendPresencePublic = false;
      $('friendPresenceList').replaceChildren();
      $('friendPresenceOptin').checked = false;
      return;
    }
    const uid = authUser.id;
    friendPresenceUserId = uid;
    try {
      const settings = await friendRpc('friend_my_presence_settings');
      if (authUser?.id !== uid) return;
      friendPresencePublic = !!settings?.enabled;
      $('friendPresenceOptin').checked = friendPresencePublic;
      if (friendPresencePublic) await friendPresenceHeartbeat();
      await friendRefresh();
    } catch(e) { friendStatus('設定を読み込めません: '+e.message); }
    if (authUser?.id === uid) {
      friendPresenceTimer = setInterval(() => {
        if (authUser?.id !== uid) return;
        friendPresenceHeartbeat();
        if (document.visibilityState !== 'hidden') friendRefresh();
      },60000);
    }
  }
  function initFriendPresence() {
    $('friendPresenceOptin').addEventListener('change',async e => {
      const enabled = e.target.checked;
      try {
        await friendRpc('friend_set_presence',{p_enabled:enabled,p_name:friendDisplayName()});
        friendPresencePublic = enabled;
        friendStatus(enabled ? '公開を許可しました。友達にアプリ利用状況が表示されます。' : '非公開にしました。友達には状態が表示されません。');
        if (enabled) await friendPresenceHeartbeat();
      } catch(error) {
        e.target.checked = !enabled;
        friendStatus('設定の変更に失敗しました: '+error.message);
      }
    });
    $('friendCreateInvite').addEventListener('click',async () => {
      try {
        const code = await friendRpc('friend_create_invite');
        const output = $('friendInviteOutput');
        output.replaceChildren();
        const label = document.createElement('span');
        label.textContent = '招待コード（7日間有効・1回限り）：';
        const value = document.createElement('code');
        value.className = 'friend-invite-code';
        value.textContent = String(code);
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.textContent = 'コードをコピー';
        copy.addEventListener('click',async () => {
          try { await navigator.clipboard.writeText(String(code)); friendStatus('招待コードをコピーしました。'); }
          catch(_) { friendStatus('コードを長押ししてコピーしてください。'); }
        });
        output.append(label,value,copy);
      } catch(e) { friendStatus('招待コードを発行できません: '+e.message); }
    });
    $('friendAcceptInvite').addEventListener('click',async () => {
      const code = $('friendInviteInput').value.trim();
      if (!code) return friendStatus('招待コードを入力してください。');
      try {
        await friendRpc('friend_accept_invite',{p_code:code});
        $('friendInviteInput').value = '';
        friendStatus('友達を追加しました。');
        await friendRefresh();
      } catch(e) { friendStatus('友達を追加できません: '+e.message); }
    });
    $('friendRefresh').addEventListener('click',friendRefresh);
    document.addEventListener('visibilitychange',() => {
      if (document.visibilityState === 'visible' && authUser) {
        friendPresenceHeartbeat();
        friendRefresh();
      }
    });
  }

  function displayAuth() {
    const account = $('discordAccount');
    const status = $('shareAuthStatus');
    if (!supabaseClient) {
      const msg = '共有機能の読み込みに失敗しました。通信環境を確認してください。';
      account.textContent = msg; status.textContent = msg;
    } else if (discordRoleAuthPending) {
      account.textContent='🔄 Discordの指定ロールを確認しています…';
      status.textContent='ロール確認が完了するまでログイン機能は使えません。';
    } else if (authUser) {
      const profile = authUser.user_metadata || {};
      // Discordの表示名（global_name）を優先。未取得なら従来のユーザー名にフォールバック。
      const name = profile.global_name || profile.globalName || profile.custom_claims?.global_name
        || profile.full_name || profile.name || profile.user_name || authUser.email || 'Discordユーザー';
      account.replaceChildren();
      const line = document.createElement('div'); line.className = 'share-user';
      if (profile.avatar_url && /^https:\/\//.test(profile.avatar_url)) {
        const avatar = document.createElement('img'); avatar.src = profile.avatar_url; avatar.alt = '';
        avatar.referrerPolicy = 'no-referrer'; line.append(avatar);
      }
      const text = document.createElement('strong'); text.textContent = name + '（ログイン中）';
      line.append(text); account.append(line);
      status.textContent = 'Discordログイン中：登録時に「みんなに共有する」を選べます。';
    } else {
      account.textContent = discordRoleAuthError==='role_required'
        ? '⛔ ログイン拒否：指定されたDiscordロールがありません。'
        : discordRoleAuthError
          ? '⚠ Discordログインを完了できませんでした。'
          : '未ログイン：Discordでログインすると共有投稿できます。';
      status.textContent = discordRoleAuthError
        ? discordRoleResultMessage(discordRoleAuthError)
        : '未ログイン：端末内への保存は引き続き利用できます。';
    }
    $('discordLogin').hidden = !supabaseClient || !!authUser || discordRoleAuthPending;
    $('discordLogout').hidden = !authUser;
    updateLotteryVisibility();
    // Never display another account's private reminders after sign-out or role recheck.
    if(!authUser)window.TorecaLotteryNotify?.clear?.();
    const roleCheck=$('discordRoleCheck');
    // A transient outage must preserve the saved Supabase session and allow a
    // manual retry. A real role rejection still requires a fresh Discord login.
    const retryable=discordRoleAuthError&&
      !['role_required','login_required','discord_login_required'].includes(discordRoleAuthError);
    if(roleCheck){
      roleCheck.disabled=!!discordRoleCheckBusy||!supabaseClient||
        discordRoleAuthPending||(!authUser&&!retryable);
      roleCheck.textContent=discordRoleAuthError==='oauth_login_failed'
        ? 'Discordログインをやり直す' : 'ログイン権限を再確認';
    }
    if($('discordRoleStatus')){
      $('discordRoleStatus').textContent=discordRoleAuthPending
        ? '🔄 Discordロールを自動確認しています…'
        : discordRoleAuthError
          ? discordRoleResultMessage(discordRoleAuthError)
          : authUser
            ? '✅ 指定ロール認証済み。ログインを許可しています。'
            : 'Discordログイン後に自動確認します。';
    }
    $('publishReport').disabled = !authUser;
    if (!authUser) $('publishReport').checked = false;
    $('publishHint').textContent = authUser
      ? 'チェックを入れると共有データベースに投稿します。外すと端末内にだけ保存します。'
      : '共有するには画面上部の「ログイン」ボタンからDiscordでログインしてください。';
    renderMyShared();
    updateDeveloperTab();
    window.TorecaInfoPlaza?.onAuthChanged?.();
    window.TorecaPokemonCards?.onAuthChanged?.();
    window.TorecaStoreAliases?.onAuthChanged?.();
    window.TorecaSupabaseUsage?.onAuthChanged?.();
    window.TorecaAdminLoginUsers?.onAuthChanged?.();
    window.TorecaSalesReference?.onAuthChanged?.();
    window.TorecaStoreMaps?.onAuthChanged?.();
    window.TorecaUnifiedReview?.onAuthChanged?.();
    window.TorecaApplicationReturn?.onAuthChanged?.();
    restoreProtectedTabAfterAuth();
    if (isDeveloper()) { renderCloudAdminLists(); loadLotteryDevResults(); }
    lpExtRenderAdmin();
    if ($('lpCards')) renderLottery();
    refreshWishlistForAccount();
    refreshLotteryTrackerForAccount();
    lpResultsRefresh(true);
    window.TorecaStoreUI?.refresh?.(true);
    refreshLotteryOnsiteReports(true);
    refreshLotteryOnsiteArchive(true);
    queueMicrotask(() => friendPresenceAuthChanged());
  }

  async function loadSharedReports() {
    if (!supabaseClient) return;
    const {data,error} = await supabaseClient.from(SHARED_TABLE)
      .select('id,user_id,shop,product,category,found_at,status,memo,lat,lng')
      .order('found_at', {ascending:false}).limit(1000);
    if (error) { $('sharedStatus').textContent = '共有情報の取得に失敗: ' + error.message; return; }
    sharedReports = (data || []).map(fromShared).filter(validReport);
    $('sharedStatus').textContent = `共有情報：${sharedReports.length}件（最大1000件を取得）`;
    renderAndFitMap();
    renderMyShared();
  }

  function renderMyShared() {
    const target = $('mySharedList'); if (!target) return;
    const own = authUser ? sharedReports.filter(r => r.ownerId === authUser.id) : [];
    target.innerHTML = own.length ? [...own]
      .sort((a,b)=>b.foundAt.localeCompare(a.foundAt)).map(card).join('') :
      '<p class="hint">'+(authUser?'共有した投稿はありません。':'Discordでログインすると自分の共有投稿が表示されます。')+'</p>';
  }

  function consumeDiscordHookRedirectError(){
    // A failed Supabase Auth token hook returns to OAuth redirectTo without
    // a session. Display a fixed, safe message instead of raw URL text.
    try{
      const url=new URL(window.location.href);
      const query=url.searchParams;
      const fragment=new URLSearchParams(url.hash.replace(/^#/,''));
      const code=query.get('error')||fragment.get('error');
      if(!code)return;
      const description=(query.get('error_description')||
        fragment.get('error_description')||'').replace(/\\+/g,' ');
      discordRoleAuthError=/Discord role required/i.test(description)
        ? 'role_required' : 'oauth_login_failed';
      for(const key of ['error','error_code','error_description']){
        query.delete(key);
        fragment.delete(key);
      }
      // The OAuth error fragment is not needed after showing the message.
      url.hash='';
      window.history.replaceState(window.history.state,'',url.href);
    }catch{}
  }

  async function initShared() {
    consumeDiscordHookRedirectError();
    if (!window.supabase?.createClient) { displayAuth(); return; }
    const oauthCallback=new URL(window.location.href).searchParams.has('code');
    supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
      // PKCE commits a new Discord identity before exchanging the code. The
      // pre-token role hook can then look it up through the trusted Admin API.
      // Implicit OAuth calls that hook inside the uncommitted signup, causing
      // a 404 for first-time users. Existing saved sessions remain usable.
      auth: {flowType:'pkce', detectSessionInUrl:true, persistSession:true, autoRefreshToken:true}
    });
    supabaseClient.auth.onAuthStateChange((event,session) => {
      if(event==='SIGNED_OUT'){
        // Also invalidates any late response from a previous role check.
        ++discordRoleAuthGeneration;
        discordRoleVerification=null;
        discordRoleVerifiedToken='';
        discordRoleAuthPending=false;
        authUser=null;
        displayAuth();
      }else if(['INITIAL_SESSION','SIGNED_IN','TOKEN_REFRESHED'].includes(event)){
        // Never await Supabase requests from inside the auth callback.
        setTimeout(async()=>{
          // Ignore stale auth notifications queued before logout or account
          // switching, so a signed-out user cannot be reauthorized.
          if(!session?.access_token||!supabaseClient)return;
          try{
            const {data}=await supabaseClient.auth.getSession();
            if(data?.session?.access_token!==session.access_token)return;
            await requireDiscordRole(data.session);
          }catch{
            // An unavailable session must never grant access.
          }
        },0);
      }
    });
    // getSession() alone does not surface a failed automatic code exchange.
    const {error:initializationError}=await supabaseClient.auth.initialize();
    const {data,error} = await supabaseClient.auth.getSession();
    if(oauthCallback&&!data?.session){
      const reason=initializationError?.message||error?.message||'';
      discordRoleAuthError=/Discord role required/i.test(reason)
        ? 'role_required' : 'oauth_login_failed';
    }
    if (error) $('sharedStatus').textContent = 'ログイン状態の確認に失敗: ' + error.message;
    if(data?.session) await requireDiscordRole(data.session);
    else {
      authUser=null;
      displayAuth();
      // An expired/manual signed-out session must not open private tabs.
      // Keep the pending tab so a subsequent authorized login can resume it.
      if(restoreTabAfterAuth)switchTab('group');
    }
    await loadSharedReports();
    await loadCloudData();
    await lpCloudRefresh(true);
    await lpLocationRefresh(true);
    await lpExtRefresh(true);
    await lpCardRefresh(true);
    await lpAppRefresh(true);
    await lpResultsRefresh(true);
    refreshLotteryOnsiteReports(true);
    refreshLotteryOnsiteArchive(true);
    supabaseClient.channel('pokeca-cloud-catalog-updates')
      .on('postgres_changes',{event:'*',schema:'public',table:'catalog_products'},()=>loadCloudData())
      .on('postgres_changes',{event:'*',schema:'public',table:'catalog_product_aliases'},()=>loadCloudData())
      .on('postgres_changes',{event:'*',schema:'public',table:'catalog_stores'},()=>loadCloudData())
      .subscribe();
    window.addEventListener('focus',()=>{
      loadCloudData();lpCloudRefresh(true);lpLocationRefresh(true);lpExtRefresh(true);
      lpCardRefresh(true);lpAppRefresh(true);refreshWishlistForAccount();
      refreshLotteryTrackerForAccount(true);lpResultsRefresh(true);
      refreshLotteryOnsiteReports(true);refreshLotteryOnsiteArchive(true);
      if($('lotteryView')?.classList.contains('active'))
        window.TorecaSalesReference?.refresh?.(true);
    });
    supabaseClient.channel('pokeca-lottery-card-updates')
      .on('postgres_changes',{event:'*',schema:'public',table:LP_CARD_TABLE},()=>lpCardRefresh(true))
      .on('postgres_changes',{event:'INSERT',schema:'public',table:LP_DISCORD_INTAKE_TABLE},()=>{
        if(document.visibilityState==='visible'&&$('lotteryView')?.classList.contains('active'))
          void lpDiscordIntakeRefresh();
      })
      .subscribe();
    supabaseClient.channel('pokeca-app-lottery-updates')
      .on('postgres_changes',{event:'*',schema:'public',table:LP_APP_TABLE},()=>lpAppRefresh(true))
      .subscribe();
    supabaseClient.channel('pokeca-wishlist-updates')
      .on('postgres_changes',{event:'*',schema:'public',table:WISHLIST_TABLE},
        payload => { if (payload.new?.user_id === authUser?.id) refreshWishlistForAccount(); })
      .subscribe();
    sharedChannel = supabaseClient.channel('pokeca-shared-report-updates')
      .on('postgres_changes',{event:'*',schema:'public',table:SHARED_TABLE},() => loadSharedReports())
      .subscribe();
  }

  let discordRoleCheckBusy=false;

  function discordRoleResultMessage(code,allowed=false){
    if(allowed)return '✅ 指定ロール認証済み。ログインを許可しています。';
    const messages={
      not_configured:'⚠ 認証用Botの設定が未完了です。管理者に連絡してください。',
      login_required:'⚠ Discordログインが必要です。',
      discord_login_required:'⚠ Discord認証に問題があります。もう一度ログインしてください。',
      role_required:'⛔ 指定ロールがないためログインできません。サーバー管理者に確認してください。',
      oauth_login_failed:'⚠ ログインを完了できませんでした。「Discordログインをやり直す」から、このブラウザで再度ログインしてください。',
      role_check_unavailable:'⚠ 通信エラーでロールを確認できませんでした。ログイン情報は保持しています。「ログイン権限を再確認」から再試行してください。',
      identity_unavailable:'⚠ 認証情報を確認できませんでした。保存されたログイン情報は保持しています。再確認してください。',
      access_store_unavailable:'⚠ 認証結果を保存できませんでした。ログイン情報は保持しています。再確認してください。',
    };
    return messages[code]||'⚠ ロール認証を完了できませんでした。再度ログインしてください。';
  }

  async function discordRoleVerifyToken(accessToken){
    if(typeof accessToken!=='string'||!accessToken)
      return {allowed:false,error:'login_required'};
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),15000);
    try{
      const response=await fetch(SUPABASE_URL+'/functions/v1/discord-role-access',{
        method:'POST',cache:'no-store',signal:controller.signal,
        headers:{
          'Authorization':'Bearer '+accessToken,
          'apikey':SUPABASE_KEY,
          'Content-Type':'application/json'
        },
        body:'{}'
      });
      const result=await response.json().catch(()=>({}));
      return {
        allowed:response.ok&&result?.allowed===true,
        error:typeof result?.error==='string'?result.error:
          response.status===403?'role_required':'role_check_unavailable'
      };
    }catch{
      return {allowed:false,error:'role_check_unavailable'};
    }finally{
      clearTimeout(timeout);
    }
  }

  // Supabase Auth's signed JWT now carries a server-issued 14-day role proof.
  // A verified saved session can resume after closing the PWA without asking
  // Discord again. This is distinct from the user's editable profile metadata.
  async function trustedDiscordRoleFromToken(session){
    if(!session?.access_token||!session?.user?.id||
       typeof supabaseClient?.auth?.getClaims!=='function')return false;
    try{
      const {data,error}=await supabaseClient.auth.getClaims(session.access_token);
      if(error||!data?.claims)return false;
      const claims=data.claims;
      const now=Math.floor(Date.now()/1000);
      const until=Number(claims.toreca_discord_role_until);
      return claims.sub===session.user.id&&claims.role==='authenticated'&&
        claims.is_anonymous===false&&Number.isSafeInteger(until)&&
        until>now&&until<=now+14*24*60*60;
    }catch{return false;}
  }

  async function requireDiscordRole(session,force=false){
    const token=session?.access_token,user=session?.user;
    if(!token||!user?.id){
      authUser=null;
      displayAuth();
      return false;
    }
    // Once verified, a token refresh for this same login session does not
    // force another Discord API request. Next login or reload checks again.
    if(!force&&authUser?.id===user.id&&discordRoleVerifiedToken){
      discordRoleVerifiedToken=token;
      return true;
    }
    if(discordRoleVerification?.token===token)
      return discordRoleVerification.promise;

    const generation=++discordRoleAuthGeneration;
    authUser=null;
    discordRoleAuthPending=true;
    discordRoleAuthError='';
    displayAuth();
    const verification=(async()=>{
      // The Auth Hook has already checked Discord when this JWT was issued.
      // Rechecking via a second API call on each app launch is unnecessary.
      const remembered=!force&&await trustedDiscordRoleFromToken(session);
      if(generation!==discordRoleAuthGeneration)return false;
      if(remembered){
        discordRoleAuthPending=false;
        discordRoleVerifiedToken=token;
        discordRoleAuthError='';
        authUser=user;
        displayAuth();
        return true;
      }
      const result=await discordRoleVerifyToken(token);
      if(generation!==discordRoleAuthGeneration)return false;
      discordRoleAuthPending=false;
      if(result.allowed){
        discordRoleVerifiedToken=token;
        discordRoleAuthError='';
        authUser=user;
        displayAuth();
        return true;
      }
      // Reject actual missing roles. Temporary network errors must NOT erase
      // the persisted refresh token: the user can retry after reconnecting.
      discordRoleVerifiedToken='';
      discordRoleAuthError=result.error||'role_check_unavailable';
      authUser=null;
      displayAuth();
      if(['role_required','discord_login_required','login_required']
          .includes(discordRoleAuthError)){
        try{await supabaseClient.auth.signOut()}catch{}
      }
      if(!authUser&&discordRoleAuthError){
        displayAuth();
        switchTab('group');
      }
      return false;
    })();
    discordRoleVerification={token,promise:verification};
    try{return await verification;}
    finally{
      if(discordRoleVerification?.promise===verification)
        discordRoleVerification=null;
    }
  }

  async function checkDiscordRoleAccess(){
    const button=$('discordRoleCheck'),status=$('discordRoleStatus');
    if(!button||!status||discordRoleCheckBusy)return;
    if(!supabaseClient){
      status.textContent=discordRoleResultMessage('login_required');return;
    }
    discordRoleCheckBusy=true;
    button.disabled=true;
    try{
      const {data,error}=await supabaseClient.auth.getSession();
      if(error||!data?.session){
        // A failed pre-token hook leaves no session to recheck. Restart OAuth
        // here instead of trapping the user on a non-working retry button.
        discordRoleAuthError='oauth_login_failed';
        if(!error)await discordLogin();
        return;
      }
      await requireDiscordRole(data.session,true);
    }finally{
      discordRoleCheckBusy=false;
      displayAuth();
    }
  }

  async function discordLogin() {
    if (!supabaseClient) return alert('共有機能を読み込めませんでした。');
    const {error} = await supabaseClient.auth.signInWithOAuth({provider:'discord',options:{
      redirectTo: window.location.origin + window.location.pathname,
      scopes:'identify email'
    }});
    if (error) alert('Discordログインに失敗しました: ' + error.message);
  }

  async function discordLogout() {
    if (!supabaseClient) return;
    discordRoleAuthError='';
    ++discordRoleAuthGeneration;
    discordRoleVerifiedToken='';
    const {error} = await supabaseClient.auth.signOut();
    if (error) return alert('ログアウトに失敗しました: ' + error.message);
    authUser = null; displayAuth(); render();
  }

  function toSharedPayload(report) {
    return {shop:report.shop, product:report.product, category:report.category,
      found_at:new Date(report.foundAt).toISOString(),status:report.status,
      memo:report.memo,lat:report.lat,lng:report.lng};
  }

  async function saveSharedReport(report) {
    if (!supabaseClient || !authUser) throw new Error('Discordログインが必要です。');
    const payload = {...toSharedPayload(report),user_id:authUser.id};
    const query = sharedEditId
      ? supabaseClient.from(SHARED_TABLE).update(payload).eq('id',sharedEditId).eq('user_id',authUser.id)
      : supabaseClient.from(SHARED_TABLE).insert(payload);
    const {data,error} = await query.select('id');
    if (error) throw error;
    if (!data?.length) throw new Error('更新できませんでした。投稿者本人か確認してください。');
    await loadSharedReports();
  }

  async function deleteSharedReport(report) {
    if (!authUser || report.ownerId !== authUser.id) return alert('自分の共有投稿のみ削除できます。');
    if (!confirm('この共有投稿を削除しますか？ ほかの利用者の地図からも消えます。')) return;
    const {data,error} = await supabaseClient.from(SHARED_TABLE)
      .delete().eq('id',report.id).eq('user_id',authUser.id).select('id');
    if (error || !data?.length) return alert('削除できませんでした: ' + (error?.message || '権限を確認してください。'));
    await loadSharedReports();
  }

  // ========================================
  // 地図
  // ========================================

  function initMap() {
    if (typeof L === 'undefined') {
      get('map').textContent =
        '地図ライブラリを読み込めませんでした。';
      console.error('Leafletが読み込まれていません');
      return;
    }

    try {
      map = L.map('map').setView(
        [36.5551, 139.8828], 12
      );

      L.tileLayer(
        'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
        {
          maxZoom: 19,
          attribution: '&copy; OpenStreetMap contributors'
        }
      ).addTo(map);

      markers = L.layerGroup().addTo(map);

      let pressTimer = null;

      function registerPoint(point) {
        formFor(null);
        get('lat').value = point.lat.toFixed(6);
        get('lng').value = point.lng.toFixed(6);
      }

      map.on('mousedown touchstart', event => {
        clearTimeout(pressTimer);
        const point = event.latlng;
        pressTimer = setTimeout(
          () => registerPoint(point), 650
        );
      });

      map.on('mouseup touchend dragstart move', () => {
        clearTimeout(pressTimer);
      });

      map.on('contextmenu', event => {
        clearTimeout(pressTimer);
        registerPoint(event.latlng);
      });

    } catch (error) {
      console.error('地図初期化エラー:', error);
      map = null;
      markers = null;
      get('map').textContent =
        '地図の初期化に失敗しました。';
    }
  }

  function refreshMap() {
    if (!map) return;
    setTimeout(() => map.invalidateSize(), 100);
  }

  function appNavigationButtons() {
    // Login/Share moved to the header, while other tabs remain below.
    return document.querySelectorAll('nav button[data-tab], #appLoginOpen[data-tab]');
  }

  // Private app pages are only shown inside an approved Discord login.
  // This is a view/navigation rule, NOT protection for public JSON endpoints.
  const LOTTERY_LOGIN_TABS=['lottery','lotteryManage','lotteryResults','appLottery','pokemonCards'];

  // v21.140: A tab captured by manual refresh may need authentication.
  // Do not navigate there until Supabase has restored and approved the user.
  function deferProtectedTabUntilAuth(tab){
    if(LOTTERY_LOGIN_TABS.includes(tab)||tab==='dev'){
      restoreTabAfterAuth=tab;
      return 'map';  // Neutral loading view while the session is checked.
    }
    return tab;
  }

  function restoreProtectedTabAfterAuth(){
    if(!authUser||discordRoleAuthPending||!restoreTabAfterAuth)return false;
    const tab=restoreTabAfterAuth;
    restoreTabAfterAuth='';
    if(tab==='dev'&&!isDeveloper())return false;
    switchTab(tab);
    return true;
  }

  function updateLotteryVisibility(){
    const signedIn=!!authUser&&!discordRoleAuthPending;
    for(const tab of LOTTERY_LOGIN_TABS){
      const button=document.querySelector('nav button[data-tab="'+tab+'"]');
      if(button)button.hidden=!signedIn;
      const view=$(tab+'View');
      if(view)view.hidden=!signedIn;
    }
    if(!signedIn&&LOTTERY_LOGIN_TABS.some(tab=>
        document.getElementById(tab+'View')?.classList.contains('active'))){
      switchTab('group');
    }
  }

  function switchTab(tab) {
    // Legacy History deep links open the folded section inside Registration.
    const historyRequested=tab==='history';
    if(historyRequested)tab='add';
    // Direct links, stale active tabs and programmatic navigation also require login.
    if(LOTTERY_LOGIN_TABS.includes(tab)&&(!authUser||discordRoleAuthPending))
      tab='group';
    if ($('mapFilterDrawer') && !$('mapFilterDrawer').hidden && tab !== 'map') setMapFilterOpen(false);
    if (tab === 'dev' && !isDeveloper()) tab = 'map';
    const changedTab = !document.getElementById(tab+'View')?.classList.contains('active');
    document.querySelectorAll('.view').forEach(view => {
      view.classList.toggle(
        'active', view.id === `${tab}View`
      );
    });

    appNavigationButtons().forEach(button => {
      const active=button.dataset.tab===tab||(tab==='pokemonCards'&&button.dataset.tab==='infoPlaza');
      button.classList.toggle('active',active);
      if(button.id==='appLoginOpen'){
        if(active)button.setAttribute('aria-current','page');
        else button.removeAttribute('aria-current');
      }
    });

    // The content shares one scroll container across tabs. Retaining the prior
    // tab's scroll position can make short views such as History appear blank.
    if (changedTab) {
      const area=$('appScrollArea');
      if(area)area.scrollTop=0;
    }
    if (tab === 'add') {
      const historyFold=$('reportHistoryFold');
      if(historyFold && (changedTab||historyRequested)) historyFold.open=historyRequested;
      if(historyRequested){
        renderMyShared();
        if(supabaseClient)loadSharedReports();
      }
    }
    if (tab === 'map') refreshMap();
    if (tab === 'lottery') { loadLotteryEvents(); void lpDiscordIntakeRefresh(); lpCloudRefresh(); lpLocationRefresh(); lpExtRefresh(); lpCardRefresh(); refreshLotteryTrackerForAccount(); refreshLotteryOnsiteReports(); refreshLotteryOnsiteArchive(); globalThis.window?.TorecaSalesReference?.refresh?.(); }
    if (tab === 'appLottery') { loadLotteryEvents(); lpAppRefresh(true); refreshLotteryTrackerForAccount(); refreshLotteryOnsiteReports(); }
    if (tab === 'lotteryManage') { loadLotteryEvents(); lpCloudRefresh(); lpLocationRefresh(); lpCardRefresh(); refreshLotteryTrackerForAccount(); refreshLotteryOnsiteReports(); renderLotteryTrackerSummary(); }
    if (tab === 'lotteryResults') { loadLotteryEvents(); lpCloudRefresh(); lpLocationRefresh(); lpExtRefresh(); lpCardRefresh(); lpAppRefresh(); lpResultsRefresh(true); lpResultsRender(); }
    if (tab === 'dev' && isDeveloper()) { loadLotteryEvents(); loadLotteryDevResults(); lpCloudRefresh(); lpLocationRefresh(); lpExtRefresh(); lpCardRefresh(); refreshDeveloperSalePreview(); }
    // Browser integrations are optional in isolated regression-test contexts.
    globalThis.window?.TorecaInfoPlaza?.onTabChanged?.(tab);
    globalThis.window?.TorecaPokemonCards?.onTabChanged?.(tab);
    globalThis.window?.TorecaStoreAliases?.onTabChanged?.(tab);
    globalThis.window?.TorecaStoreMaps?.onTabChanged?.(tab);
    globalThis.window?.TorecaAdminLoginUsers?.onTabChanged?.(tab);
    render();
  }


  // マップ検索サイドバー
  function setMapFilterOpen(open) {
    const drawer = $('mapFilterDrawer');
    const overlay = $('mapFilterOverlay');
    if (!drawer || !overlay) return;
    drawer.hidden = !open;
    overlay.hidden = !open;
    drawer.setAttribute('aria-hidden', String(!open));
    $('openMapFilters').setAttribute('aria-expanded', String(open));
    document.body.classList.toggle('map-filter-locked', open);
    if (open) {
      $('closeMapFilters').focus();
    } else {
      closeMapProductDropdown();
      $('openMapFilters').focus();
      refreshMap();
    }
  }

  function initMapFilterDrawer() {
    $('openMapFilters').addEventListener('click', () => setMapFilterOpen(true));
    $('closeMapFilters').addEventListener('click', () => setMapFilterOpen(false));
    $('applyMapFilters').addEventListener('click', () => setMapFilterOpen(false));
    $('mapFilterOverlay').addEventListener('click', () => setMapFilterOpen(false));
    document.addEventListener('keydown', event => {
      if ($('mapFilterDrawer').hidden) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        setMapFilterOpen(false);
      }
      if (event.key === 'Tab') {
        const focusable = [...$('mapFilterDrawer').querySelectorAll('button:not([disabled]):not([hidden]),input:not([disabled]),select:not([disabled])')]
          .filter(element => element.getClientRects().length > 0);
        if (!focusable.length) return;
        const first = focusable[0], last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {event.preventDefault();last.focus();}
        else if (!event.shiftKey && document.activeElement === last) {event.preventDefault();first.focus();}
      }
    });
  }

  // ========================================
  // 履歴表示
  // ========================================

  function inPeriod(r) {
    const period = get('period').value;
    if (period === 'all') return true;

    const time = new Date(r.foundAt).getTime();
    const now = Date.now();

    if (!Number.isFinite(time)) return false;

    if (period === 'week') {
      return time >= now - 7 * 86400000 && time <= now;
    }

    return new Date(r.foundAt).toDateString() ===
      new Date().toDateString();
  }

  function card(r) {
    const category = r.category === 'deck'
      ? '構築デッキ'
      : '拡張パック';

    const mine = !r.shared || (authUser && r.ownerId === authUser.id);
    return `
      <article class="entry">
        <h3>${escape(globalThis.window?.TorecaStoreAliases?.name?.(r.shop)||r.shop)} ${r.shared ? '<span class="share-tag">共有</span>' : '<span class="share-tag">端末内</span>'}</h3>
        <p>
          <strong>${escape(r.product)}</strong>
          · ${escape(r.status || '')}
          · ${category}
        </p>
        <p>${escape(r.foundAt.replace('T', ' '))}</p>
        ${r.memo ? `<p>${escape(r.memo)}</p>` : ''}
        <div class="actions">
          <button data-action="view"
                  data-id="${escape(r.id)}">地図で見る</button>
          <button data-action="edit"
                  data-id="${escape(r.id)}">編集</button>
          <button data-action="delete"
                  data-id="${escape(r.id)}">削除</button>
        </div>
      </article>
    `;
  }

  function render() {
    const sorted = [...reports].sort(
      (a, b) => b.foundAt.localeCompare(a.foundAt)
    );

    get('historyList').innerHTML = sorted.length
      ? sorted.map(card).join('')
      : '<p class="hint">まだ発見記録がありません。</p>';

    const visible = allReports().sort((a,b) => b.foundAt.localeCompare(a.foundAt)).filter(r => inPeriod(r) && mapReportMatches(r));
    get('mapFilterCount').textContent = `該当する発見情報：${visible.length}件`; 

    get('mapList').innerHTML = visible.length
      ? visible.map(card).join('')
      : '<p class="hint">この期間の発見記録はありません。</p>';

    if (!markers || typeof L === 'undefined') return;

    markers.clearLayers();

    visible.forEach(r => {
      L.marker([Number(r.lat), Number(r.lng)])
        .addTo(markers)
        .bindPopup(`
          <strong>${escape(globalThis.window?.TorecaStoreAliases?.name?.(r.shop)||r.shop)}</strong>
          <p>${escape(r.product)}</p>
          <small>
            ${escape(r.foundAt.replace('T', ' '))}
          </small>
        `);
    });
  }

  // 絞り込み後、該当する発見ポイントがすべて見える範囲へ移動する。
  // 通常の再描画では呼ばず、商品・カテゴリ・期間の変更時だけ実行する。
  function fitMapToFilteredReports() {
    if (!map || !markers || typeof L === 'undefined') return;

    const points = allReports()
      .filter(r => inPeriod(r) && mapReportMatches(r))
      .map(r => [Number(r.lat), Number(r.lng)])
      .filter(([lat, lng]) =>
        Number.isFinite(lat) && Number.isFinite(lng) &&
        Math.abs(lat) <= 90 && Math.abs(lng) <= 180
      );

    if (!points.length) return; // 0件なら現在の表示範囲を維持

    // スマホで地図が表示された後のサイズを使用する。
    requestAnimationFrame(() => {
      if (!document.getElementById('mapView')?.classList.contains('active')) return;
      map.invalidateSize();
      if (points.length === 1) {
        map.setView(points[0], 16, { animate: true });
      } else {
        map.fitBounds(L.latLngBounds(points), {
          padding: [36, 36],
          maxZoom: 16,
          animate: true
        });
      }
    });
  }

  function renderAndFitMap() {
    render();
    fitMapToFilteredReports();
  }

  async function handleCard(event) {
    const button = event.target.closest(
      'button[data-action]'
    );
    if (!button) return;

    const r = allReports().find(item => item.id === button.dataset.id);
    if (!r) return;

    if (r.shared && (!authUser || r.ownerId !== authUser.id) && button.dataset.action !== 'view') return;
    if (r.shared && button.dataset.action === 'delete') { await deleteSharedReport(r); return; }
    if (button.dataset.action === 'delete') {
      if (!confirm('この端末内の発見記録を削除しますか？')) return;

      reports = reports.filter(item => item.id !== r.id);
      saveReports();
      render();
      return;
    }

    if (button.dataset.action === 'edit') {
      formFor(r);
      return;
    }

    if (button.dataset.action === 'view') {
      get('period').value = 'all';
      // 履歴の「地図で見る」は商品フィルターを解除して確実に表示
      mapSelectedProducts = [];
      get('mapCategoryPack').checked = true;
      get('mapCategoryDeck').checked = true;
      updateMapFilterUI();
      switchTab('map');

      if (map) {
        map.setView([Number(r.lat), Number(r.lng)], 16);
        markers.eachLayer(marker => {
          const pos = marker.getLatLng();
          if (
            pos.lat === Number(r.lat) &&
            pos.lng === Number(r.lng)
          ) {
            marker.openPopup();
          }
        });
      }
    }
  }

  // ========================================
  // カテゴリ選択
  // ========================================

  function selectedCategories() {
    const selected = [];

    if (get('categoryPack').checked) {
      selected.push('pack');
    }
    if (get('categoryDeck').checked) {
      selected.push('deck');
    }

    return selected;
  }

  function updateCategoryHint() {
    const selected = selectedCategories();
    let message = '';

    if (selected.length === 0) {
      message = '商品カテゴリを1つ以上選択してください。';
    } else if (selected.length === 2) {
      message = '拡張パックと構築デッキの両方を検索します。';
    } else if (selected[0] === 'pack') {
      message = '拡張パックの商品を検索します。';
    } else {
      message = '構築デッキ・スターターセットを検索します。';
    }

    get('categoryHint').textContent = message;
  }

  function currentProducts() {
    const selected = selectedCategories();
    const result = [];

    if (selected.includes('pack')) {
      result.push(
        ...packs.map(p => ({ ...p, category: 'pack' }))
      );
    }

    if (selected.includes('deck')) {
      result.push(
        ...decks.map(p => ({ ...p, category: 'deck' }))
      );
    }

    return result.sort(
      (a, b) => productDateValue(b.date) -
        productDateValue(a.date)
    );
  }

  function categoryChanged() {
    // 以前選んだ商品がカテゴリ変更後も
    // 誤って保存されないよう選択を解除
    selectedProduct = null;
    selectedRegistrationProducts = selectedRegistrationProducts.filter(p => selectedCategories().includes(p.category));
    updateRegistrationProducts();
    get('product').value = '';
    updateCategoryHint();
    closeProductDropdown();
  }

  // ========================================
  // 登録フォーム
  // ========================================

  function formFor(r) {
    editId = r && !r.shared ? r.id : null;
    sharedEditId = r?.shared ? r.id : null;
    selectedProduct = null;
    selectedRegistrationProducts = [];
    updateRegistrationProducts();
    $('publishReport').checked = !!r?.shared;
    $('publishReport').disabled = !!r?.shared || !authUser;

    get('formTitle').textContent = (editId || sharedEditId)
      ? '発見情報を編集'
      : '発見情報を登録';

    get('shop').value = r?.shop || '';
    get('product').value = r?.product || '';

    get('categoryPack').checked =
      r?.category !== 'deck';
    get('categoryDeck').checked =
      r?.category === 'deck';

    get('foundAt').value = r?.foundAt || nowLocal();
    get('status').value = r?.status || '販売を確認';
    get('memo').value = r?.memo || '';
    get('lat').value = r?.lat ?? '';
    get('lng').value = r?.lng ?? '';
    get('cancelEdit').hidden = !(editId || sharedEditId);

    updateCategoryHint();
    closeProductDropdown();
    // Editing a report from the inline accordion must return to the top
    // even though we remain on the Registration tab.
    if($('reportHistoryFold'))$('reportHistoryFold').open=false;
    switchTab('add');
    const area=$('appScrollArea');
    if(area)area.scrollTop=0;
  }

  async function saveForm(event) {
    event.preventDefault();
    if (savingForm) return;

    const shop = get('shop').value.trim();
    const product = get('product').value.trim();
    const foundAt = get('foundAt').value;

    const latText = get('lat').value;
    const lngText = get('lng').value;
    const lat = Number(latText);
    const lng = Number(lngText);

    if (!shop) {
      alert('店舗を選択してください。');
      return;
    }

    if (!product && !selectedRegistrationProducts.length) {
      alert('商品名を1つ以上選択または入力してください。');
      return;
    }

    if (
      latText === '' ||
      lngText === '' ||
      !Number.isFinite(lat)) {
      alert('店舗の位置情報を確認してください。');
      return;
    }

    if (
      Math.abs(lat) > 90 ||
      Math.abs(lng) > 180
    ) {
      alert('緯度・経度が正しくありません。');
      return;
    }

    if (!foundAt) {
      alert('発見日時を入力してください。');
      return;
    }

    const selected = selectedCategories();

    if (selected.length === 0) {
      alert('商品カテゴリを選択してください。');
      return;
    }

    const editing = !!(editId || sharedEditId);
    const selectedItems = editing ? [] : [...selectedRegistrationProducts];
    // 候補から追加していない手入力の商品も1件として登録できる
    if (product && !selectedItems.some(p => p.name === product)) {
      let category = null;
      if (selectedProduct && selectedProduct.name === product && selected.includes(selectedProduct.category)) {
        category = selectedProduct.category;
      } else if (selected.length === 1) {
        category = selected[0];
      } else {
        alert('手入力の商品を登録する場合はカテゴリを1つだけ選択してください。');
        return;
      }
      selectedItems.push({name: product, category});
    }
    if (editing) {
      selectedItems.length = 0;
      const category = selectedProduct && selectedProduct.name === product && selected.includes(selectedProduct.category)
        ? selectedProduct.category : selected.length === 1 ? selected[0] : null;
      if (!product || !category) {
        alert('編集時は商品を1種類選び、カテゴリを確定してください。');
        return;
      }
      selectedItems.push({name: product, category});
    }
    if (!selectedItems.length) {
      alert('登録する商品を選択してください。');
      return;
    }
    if (selectedItems.length > 20) {
      alert('一度に登録できる商品は20種類までです。');
      return;
    }

    const makeReport = item => ({
      id: editId || (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`),
      shop, product: item.name, category: item.category, foundAt,
      status: get('status').value, memo: get('memo').value.trim(), lat, lng
    });
    const batch = selectedItems.map(makeReport);
    const shared = $('publishReport').checked || !!sharedEditId;
    const submitButton = get('reportForm').querySelector('button[type="submit"]');
    savingForm = true;
    if (submitButton) submitButton.disabled = true;
    try {
      if (shared) {
        if (!supabaseClient || !authUser) throw new Error('Discordログインが必要です。');
        if (sharedEditId) {
          await saveSharedReport(batch[0]);
        } else {
          // 1商品につき1行のINSERT。DB Webhookから商品別にDiscord通知される
          const payloads = batch.map(r => ({...toSharedPayload(r), user_id: authUser.id}));
          const {data, error} = await supabaseClient.from(SHARED_TABLE).insert(payloads).select('id');
          if (error) throw error;
          if (!data || data.length !== payloads.length) throw new Error('登録件数を確認できませんでした。共有一覧を確認してください。');
          await loadSharedReports();
        }
      } else {
        const previous = reports;
        reports = editId ? reports.map(r => r.id === editId ? batch[0] : r) : [...reports, ...batch];
        try { saveReports(); } catch (error) { reports = previous; throw error; }
      }
    } catch (error) {
      alert('登録に失敗しました。\n' + error.message + '\n共有投稿の場合、再送信前に共有一覧を確認してください。');
      return;
    } finally {
      savingForm = false;
      if (submitButton) submitButton.disabled = false;
    }
    editId = null;
    sharedEditId = null;
    selectedProduct = null;
    selectedRegistrationProducts = [];
    updateRegistrationProducts();

    get('reportForm').reset();
    $('publishReport').disabled = !authUser;
    get('shop').value = '';
    get('lat').value = '';
    get('lng').value = '';
    get('foundAt').value = nowLocal();
    get('cancelEdit').hidden = true;

    updateCategoryHint();
    get('period').value = 'all';
    switchTab('map');

    if (map) {
      map.setView([lat, lng], 16);
    }
  }

  // ========================================
  // CSV読み込み
  // ========================================

  function parseCSV(source) {
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;

    const text = source.replace(/^\uFEFF/, '');

    for (let i = 0; i < text.length; i++) {
      const char = text[i];

      if (char === '"') {
        if (quoted && text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = !quoted;
        }
      } else if (char === ',' && !quoted) {
        row.push(field);
        field = '';
      } else if (
        (char === '\n' || char === '\r') && !quoted
      ) {
        if (char === '\r' && text[i + 1] === '\n') i++;

        row.push(field);
        if (row.some(value => value.trim())) {
          rows.push([...row]);
        }
        row = [];
        field = '';
      } else {
        field += char;
      }
    }

    row.push(field);
    if (row.some(value => value.trim())) rows.push(row);

    if (!rows.length) return [];

    const headers = rows.shift().map(
      header => header.trim()
    );

    return rows.map(values =>
      Object.fromEntries(
        headers.map((header, index) => [
          header,
          values[index] || ''
        ])
      )
    );
  }

  function productDateValue(value) {
    const match = String(value || '').match(
      /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/
    );
    if (!match) return 0;

    return Number(match[1]) * 10000 +
      Number(match[2]) * 100 +
      Number(match[3]);
  }

  // 旧CSVの発見マップ商品はSupabaseのcatalog_productsへ取り込み済み。
  // アプリ内ではCSVを再読み込みせず、共有商品マスターだけを参照する。
  async function loadProducts() {
    mergeCloudProducts();
  }

  // ========================================
  // 商品検索
  // ========================================

  // 商品の別名・略称はcatalog_product_aliasesで一元管理する。

  function productNorm(value) {
    return String(value || '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(
        /[\u30A1-\u30F6]/g,
        char => String.fromCharCode(
          char.charCodeAt(0) - 0x60
        )
      )
      .replace(
        /[\s\u3000・ー－‐-‒–—―_()（）「」『』]/g,
        ''
      );
  }

  // ========================================
  // マップ用 商品カテゴリ・商品名フィルター
  // ========================================
  function mapCategories() {
    const result = [];
    if (get('mapCategoryPack').checked) result.push('pack');
    if (get('mapCategoryDeck').checked) result.push('deck');
    return result;
  }

  function mapReportMatches(report) {
    const categories = mapCategories();
    const category = report.category === 'deck' ? 'deck' : 'pack';
    if (!categories.includes(category)) return false;
    const chosen = mapSelectedProducts.filter(p => categories.includes(p.category));
    if (!chosen.length) return true;
    const reportName=catalogProductCanonicalName(report.product,'pokemon');
    return chosen.some(p=>p.category===category &&
      catalogProductKey(catalogProductCanonicalName(p.name,'pokemon'))===
      catalogProductKey(reportName));
  }

  function mapProductMatches(product, query) {
    if (!query) return true;
    if (productNorm(product.name).includes(query) || productNorm(product.reading).includes(query)) return true;
    return cloudProductAliases.some(alias=>
      alias.product_id===product.id &&
      productNorm(alias.alias_name).includes(query));
  }

  function closeMapProductDropdown() {
    get('mapProductDropdown').hidden = true;
    get('mapProductSearch').setAttribute('aria-expanded', 'false');
  }

  function showMapProductDropdown() {
    const dropdown = get('mapProductDropdown');
    const query = productNorm(get('mapProductSearch').value);
    if(!query){closeMapProductDropdown();return;}
    dropdown.replaceChildren();
    const categories = mapCategories();
    const products = [
      ...(categories.includes('pack') ? packs.map(p => ({...p, category:'pack'})) : []),
      ...(categories.includes('deck') ? decks.map(p => ({...p, category:'deck'})) : [])
    ].sort((a,b) => productDateValue(b.date) - productDateValue(a.date));
    if(!categories.length||!products.length){closeMapProductDropdown();return;}
    {
      const matches = products.filter(p => mapProductMatches(p, query));
      if(!matches.length){closeMapProductDropdown();return;}
      matches.slice(0, 120).forEach(p => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'map-product-choice';
        const strong = document.createElement('strong');
        strong.textContent = p.name;
        const small = document.createElement('small');
        small.textContent = `${p.category === 'pack' ? '拡張パック' : '構築デッキ'}${p.date ? ' · '+p.date : ''}`;
        button.append(strong, small);
        button.addEventListener('click', () => {
          if (!mapSelectedProducts.some(x => x.category === p.category && x.name === p.name)) {
            mapSelectedProducts.push({name:p.name, category:p.category});
          }
          get('mapProductSearch').value = '';
          closeMapProductDropdown();
          updateMapFilterUI();
          renderAndFitMap();
        });
        dropdown.append(button);
      });
    }
    dropdown.hidden = false;
    get('mapProductSearch').setAttribute('aria-expanded', 'true');
  }

  function updateMapFilterUI() {
    const categories = mapCategories();
    get('mapCategoryHint').textContent = categories.length === 2
      ? '拡張パックと構築デッキの両方を検索します。'
      : categories.length === 1
        ? (categories[0] === 'pack' ? '拡張パックの商品を検索します。' : '構築デッキの商品を検索します。')
        : '商品カテゴリを1つ以上選択してください。';
    const box = get('mapSelectedProducts');
    box.replaceChildren();
    mapSelectedProducts.forEach((p, index) => {
      const chip = document.createElement('span');
      chip.className = 'map-product-chip';
      chip.append(document.createTextNode(catalogProductCanonicalName(p.name,'pokemon')));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', `${p.name}を解除`);
      remove.addEventListener('click', () => {
        mapSelectedProducts.splice(index, 1);
        updateMapFilterUI();
        renderAndFitMap();
      });
      chip.append(remove);
      box.append(chip);
    });
    get('mapClearProducts').hidden = mapSelectedProducts.length === 0;
  }


  // 探している商品: 未ログイン時は端末保存、ログイン時はユーザー専用クラウド保存。
  const WISHLIST_KEY = 'pokeca-wishlist-v1';
  const WISHLIST_TABLE = 'user_wishlists';
  let wishlist = [];
  let wishlistReady = false;
  let wishlistSyncSequence = 0;
  let wishlistSaveQueue = Promise.resolve();

  function normalizeWishlist(items) {
    if (!Array.isArray(items)) return [];
    const seen = new Set();
    return items.filter(p => {
      if (!p || typeof p.name !== 'string' || !['pack','deck'].includes(p.category)) return false;
      const name = p.name.trim();
      const key = p.category + ':' + productNorm(name);
      if (!name || name.length > 200 || seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0,100).map(p => ({name:p.name.trim(), category:p.category}));
  }
  function readLocalWishlist() {
    try { return normalizeWishlist(JSON.parse(localStorage.getItem(WISHLIST_KEY) || '[]')); }
    catch (_) { return []; }
  }
  function writeLocalWishlist() {
    try { localStorage.setItem(WISHLIST_KEY, JSON.stringify(wishlist)); }
    catch (_) { console.warn('探している商品の端末保存に失敗しました'); }
  }
  function wishlistStatus(message) {
    const node = get('wishlistSyncStatus');
    if (node) node.textContent = message;
  }
  function loadWishlist() {
    wishlist = readLocalWishlist();
    wishlistReady = true;
  }
  async function refreshWishlistForAccount() {
    const sequence = ++wishlistSyncSequence;
    if (!wishlistReady) return;
    if (!supabaseClient || !authUser) {
      wishlist = readLocalWishlist();
      renderWishlist();
      wishlistStatus('端末内に保存中。Discordログインで他の端末と同期できます。');
      return;
    }
    const userId = authUser.id;
    wishlistStatus('クラウドから同期中…');
    try {
      await wishlistSaveQueue;
      const {data,error} = await supabaseClient.from(WISHLIST_TABLE)
        .select('items').eq('user_id',userId).maybeSingle();
      if (error) throw error;
      if (sequence !== wishlistSyncSequence || authUser?.id !== userId) return;
      const remote = normalizeWishlist(data?.items || []);
      const migrationKey = WISHLIST_KEY + '-migrated-' + userId;
      const shouldMigrate = localStorage.getItem(migrationKey) !== '1';
      // 初回のみ既存の端末設定をクラウドに統合。以降はクラウドを正として削除も反映する。
      const merged = shouldMigrate ? normalizeWishlist([...remote,...readLocalWishlist()]) : remote;
      if (shouldMigrate) {
        const {error:saveError} = await supabaseClient.from(WISHLIST_TABLE)
          .upsert({user_id:userId,items:merged},{onConflict:'user_id'});
        if (saveError) throw saveError;
        if (sequence !== wishlistSyncSequence || authUser?.id !== userId) return;
        localStorage.setItem(migrationKey,'1');
      }
      wishlist = merged;
      writeLocalWishlist();
      renderWishlist();
      wishlistStatus('☁ 同じDiscordアカウントの端末と同期しています。');
    } catch (error) {
      if (sequence !== wishlistSyncSequence) return;
      wishlistStatus('同期できませんでした。通信とSupabase設定を確認してください：' + error.message);
    }
  }
  function saveWishlist() {
    wishlist = normalizeWishlist(wishlist);
    writeLocalWishlist();
    renderWishlist();
    if ($('lotteryView')?.classList.contains('active')) renderLottery();
    if (!supabaseClient || !authUser) {
      wishlistStatus('端末内に保存しました。Discordログインで同期できます。');
      return;
    }
    const userId = authUser.id;
    const snapshot = wishlist.map(p => ({...p}));
    wishlistStatus('クラウドに保存中…');
    wishlistSaveQueue = wishlistSaveQueue.catch(()=>{}).then(async () => {
      const {error} = await supabaseClient.from(WISHLIST_TABLE)
        .upsert({user_id:userId,items:snapshot},{onConflict:'user_id'});
      if (error) throw error;
      if (authUser?.id === userId) wishlistStatus('☁ クラウドに保存しました。');
    }).catch(error => {
      if (authUser?.id === userId) wishlistStatus('クラウド保存に失敗しました：' + error.message);
    });
  }
  function renderWishlist() {
    const list = get('wishlistSelected');
    list.replaceChildren();
    wishlist.forEach((p, index) => {
      const chip = document.createElement('span');
      chip.className = 'map-product-chip';
      chip.append(document.createTextNode(catalogProductCanonicalName(p.name,'pokemon')));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', p.name + 'を探している商品から削除');
      remove.addEventListener('click', () => { wishlist.splice(index, 1); saveWishlist(); });
      chip.append(remove);
      list.append(chip);
    });
    get('wishlistEmpty').hidden = wishlist.length > 0;
    get('wishlistSelectedHeading').textContent = `② 登録済みの探している商品（${wishlist.length}件）`;
    get('wishlistApply').disabled = wishlist.length === 0;
    updateLotteryWishlistControl();
  }
  function showWishlistChoices() {
    const input = get('wishlistSearch');
    const dropdown = get('wishlistChoices');
    const info = get('wishlistSearchInfo');
    const query = productNorm(input.value);
    dropdown.replaceChildren();
    if (!query) {
      dropdown.hidden = true;
      info.textContent = '商品名を入力すると、ここに候補が表示されます。';
      input.setAttribute('aria-expanded','false');
      return;
    }
    const allProducts = [
      ...packs.map(p => ({...p, category:'pack'})),
      ...decks.map(p => ({...p, category:'deck'}))
    ];
    if (!allProducts.length) {
      info.textContent = '商品一覧を読み込み中です。少し待ってから検索してください。';
      dropdown.hidden = true;
      input.setAttribute('aria-expanded','false');
      return;
    }
    const matches = allProducts
      .filter(p => mapProductMatches(p, query))
      .filter(p => !wishlist.some(x => x.category === p.category && productNorm(x.name) === productNorm(p.name)))
      .sort((a,b) => productDateValue(b.date) - productDateValue(a.date));
    info.textContent = matches.length ? `検索結果：${matches.length}件（候補をタップして追加）` : '該当する未登録の商品はありません。別の名前でも検索できます。';
    matches.slice(0, 40).forEach(p => {
      const button = document.createElement('button');
      button.type = 'button';
      const main = document.createElement('span');
      main.className = 'wishlist-choice-main';
      const name = document.createElement('strong');
      name.textContent = p.name;
      const details = document.createElement('small');
      details.textContent = (p.category === 'deck' ? '構築デッキ・スターターセット' : '拡張パック') + (p.date ? ' · ' + p.date : '');
      main.append(name, details);
      const add = document.createElement('span');
      add.className = 'wishlist-choice-add';
      add.textContent = '＋ 追加';
      button.append(main, add);
      button.addEventListener('click', () => {
        wishlist.push({name:p.name, category:p.category});
        input.value = '';
        dropdown.hidden = true;
        input.setAttribute('aria-expanded','false');
        info.textContent = `「${p.name}」を登録しました。続けて別の商品も検索できます。`;
        saveWishlist();
      });
      dropdown.append(button);
    });
    dropdown.hidden = matches.length === 0;
    input.setAttribute('aria-expanded',String(matches.length > 0));
  }
  function initWishlist() {
    loadWishlist();
    renderWishlist();
    get('wishlistSearchInfo').textContent = '商品名を入力すると、ここに候補が表示されます。';
    const input = get('wishlistSearch');
    input.addEventListener('input', showWishlistChoices);
    input.addEventListener('focus', showWishlistChoices);
    input.addEventListener('keydown', e => {
      if (e.key === 'Escape') { get('wishlistChoices').hidden = true; input.setAttribute('aria-expanded','false'); }
    });
    document.addEventListener('pointerdown', e => {
      if (!e.target.closest('.wishlist-panel')) {
        get('wishlistChoices').hidden = true;
        input.setAttribute('aria-expanded','false');
      }
    });
    get('wishlistApply').addEventListener('click', () => {
      if (!wishlist.length) return;
      get('mapCategoryPack').checked = wishlist.some(p => p.category === 'pack');
      get('mapCategoryDeck').checked = wishlist.some(p => p.category === 'deck');
      mapSelectedProducts = wishlist.map(p => ({...p}));
      closeMapProductDropdown();
      updateMapFilterUI();
      renderAndFitMap();
      setMapFilterOpen(false);
    });
    get('wishlistResetFilter').addEventListener('click', () => {
      mapSelectedProducts = [];
      get('mapCategoryPack').checked = true;
      get('mapCategoryDeck').checked = true;
      updateMapFilterUI();
      renderAndFitMap();
    });
  }

  function initMapProductFilter() {
    ['mapCategoryPack','mapCategoryDeck'].forEach(id => {
      get(id).addEventListener('change', () => {
        // 選択されていないカテゴリの商品は選択リストからも外す
        mapSelectedProducts = mapSelectedProducts.filter(p => mapCategories().includes(p.category));
        closeMapProductDropdown();
        updateMapFilterUI();
        renderAndFitMap();
      });
    });
    const input = get('mapProductSearch');
    input.addEventListener('focus', showMapProductDropdown);
    input.addEventListener('input', showMapProductDropdown);
    input.addEventListener('keydown', e => {
      if (e.key === 'Escape') closeMapProductDropdown();
      if (e.key === 'Enter') e.preventDefault();
    });
    get('mapClearProducts').addEventListener('click', () => {
      mapSelectedProducts = [];
      input.value = '';
      closeMapProductDropdown();
      updateMapFilterUI();
      renderAndFitMap();
    });
    document.addEventListener('pointerdown', e => {
      if (!e.target.closest('.map-product-input-wrap')) closeMapProductDropdown();
    });
    updateMapFilterUI();
  }

  function updateRegistrationProducts() {
    const box = $('registrationSelectedProducts');
    if (!box) return;
    box.replaceChildren();
    selectedRegistrationProducts.forEach((item, index) => {
      const chip = document.createElement('span');
      chip.className = 'map-product-chip';
      chip.append(document.createTextNode(item.name));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', item.name + 'を解除');
      remove.addEventListener('click', () => {
        selectedRegistrationProducts.splice(index, 1);
        updateRegistrationProducts();
      });
      chip.append(remove);
      box.append(chip);
    });
    const hint = $('registrationSelectionHint');
    if (hint) hint.textContent = selectedRegistrationProducts.length
      ? `${selectedRegistrationProducts.length}種類を選択中。保存すると商品ごとに別々の発見情報になります。`
      : '候補をタップすると複数の商品を追加できます。';
    const input = $('product');
    if (input) input.required = selectedRegistrationProducts.length === 0;
  }

  let productDropdown = null;

  function closeProductDropdown() {
    if (!productDropdown) return;
    productDropdown.hidden = true;
    get('product').setAttribute('aria-expanded', 'false');
  }

  function showProductDropdown() {
    if (!productDropdown) return;
    const input=get('product'),query=productNorm(input.value);
    const products=currentProducts();
    productDropdown.replaceChildren();
    if(!query||!selectedCategories().length||!products.length){
      closeProductDropdown();return;
    }
    const matches=products.filter(p=>mapProductMatches(p,query));
    if(!matches.length){closeProductDropdown();return;}

    matches.slice(0, 150).forEach(p => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'product-result';

      const name = document.createElement('strong');
      name.textContent = p.name;

      const detail = document.createElement('small');
      detail.style.display = 'block';
      detail.style.color = '#64748b';
      detail.style.marginTop = '4px';

      const category = p.category === 'deck'
        ? '構築デッキ'
        : '拡張パック';

      detail.textContent = [
        category,
        p.date,
        p.price ? `${p.price}円` : '',
        p.tax
      ].filter(Boolean).join(' · ');

      button.append(name, detail);

      button.addEventListener('click', () => {
        if (editId || sharedEditId) {
          input.value = p.name;
          selectedProduct = {name:p.name, category:p.category};
        } else {
          if (!selectedRegistrationProducts.some(x => x.name === p.name && x.category === p.category)) {
            if (selectedRegistrationProducts.length >= 20) return alert('一度に20種類まで選択できます。');
            selectedRegistrationProducts.push({name:p.name, category:p.category});
          }
          input.value = '';
          selectedProduct = null;
          updateRegistrationProducts();
        }
        closeProductDropdown();
      });

      productDropdown.append(button);
    });

    productDropdown.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  }

  function initProductDropdown() {
    const input = get('product');

    const wrapper = document.createElement('div');
    wrapper.className = 'product-input-wrap';

    input.parentNode.insertBefore(wrapper, input);
    wrapper.append(input);

    productDropdown = document.createElement('div');
    productDropdown.id = 'packDropdown';
    productDropdown.className = 'product-dropdown';
    productDropdown.hidden = true;
    wrapper.append(productDropdown);

    input.setAttribute('autocomplete', 'off');

    input.addEventListener('focus', showProductDropdown);
    input.addEventListener('click', showProductDropdown);

    input.addEventListener('input', () => {
      selectedProduct = null;
      showProductDropdown();
    });

    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') event.preventDefault();
      if (event.key === 'Escape') {
        closeProductDropdown();
      }
    });

    ['categoryPack', 'categoryDeck'].forEach(id => {
      get(id).addEventListener('change', categoryChanged);
    });

    document.addEventListener('pointerdown', event => {
      if (!wrapper.contains(event.target)) {
        closeProductDropdown();
      }
    });
  }

  // ========================================
  // 店舗データ
  // ========================================

  const STORE_CATEGORIES = [
    'コンビニ', 'TSUTAYA', 'GEO', 'ヨドバシカメラ',
    'コジマ', 'ヤマダデンキ', 'カードショップ'
  ];

  function inferStoreCategory(p) {
    if (STORE_CATEGORIES.includes(p.category)) return p.category;
    const name = String(p.name || '').normalize('NFKC').toLowerCase();
    if (/tsutaya|ツタヤ/.test(name)) return 'TSUTAYA';
    if (/ゲオ|\bgeo\b/.test(name)) return 'GEO';
    if (/ヨドバシ/.test(name)) return 'ヨドバシカメラ';
    if (/コジマ/.test(name)) return 'コジマ';
    if (/ヤマダ|テックランド|yamada/i.test(name)) return 'ヤマダデンキ';
    if (/カードラボ|トレカ|バトロコ|駿河屋|ganryu|wondergoo|bookoff|ホビーオフ|イエローサブマリン|きんこん館|ポケットトレジャー|tiny frontier|コーギーアール|quest/i.test(name)) return 'カードショップ';
    return 'コンビニ';
  }

  function isStore(p) {
    if (!p || typeof p.name !== 'string' || !p.name.trim()) return false;
    if (p.lat === '' || p.lng === '' || p.lat == null || p.lng == null) return false;
    return Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)) &&
      Number(p.lat) > 35 && Number(p.lat) < 38 &&
      Number(p.lng) > 138 && Number(p.lng) < 141;
  }

  function norm(value) {
    return String(value || '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\s\u3000・ー－-]/g, '');
  }

  function brandNorm(value) {
    const text = norm(value);

    if (/^(セブン|seven|7eleven)/.test(text)) {
      return 'seven';
    }
    if (/^(ファミマ|ファミリマト|ファミリーマート|familymart)/.test(text)) {
      return 'familymart';
    }
    if (/^(ローソン|ロソン|lawson)/.test(text)) {
      return 'lawson';
    }
    if (/^(ミニストップ|ministop)/.test(text)) {
      return 'ministop';
    }
    return text;
  }

  function storeKey(p) {
    return norm(p.name) + '|' +
      Number(p.lat).toFixed(6) + '|' +
      Number(p.lng).toFixed(6);
  }

  function updateStoreCount() {
    const count = stores.length + cloudStores.filter(s=>!stores.some(p=>storeKey(p)===storeKey(s))).length;
    get('storeCount').textContent = `登録店舗 ${count}件（端末保存＋CSV）`;
    const status = $('storeDataStatus');
    if (status) status.textContent = `${count}店舗を検索できます。`;
  }

  function addStores(items) {
    const existing = new Map(stores.map((p, i) => [storeKey(p), i]));
    let added = 0;
    items.filter(isStore).forEach(p => {
      const item = {
        id: String(p.id || '').trim(),
        name: String(p.name).trim(),
        city: String(p.city || '').trim(),
        address: String(p.address || '').trim(),
        category: inferStoreCategory(p),
        lat: Number(p.lat), lng: Number(p.lng)
      };
      const key = storeKey(item);
      if (existing.has(key)) {
        const index = existing.get(key);
        const old = stores[index];
        // CSV側の分類・住所で既存の古いデータを補完する。
        stores[index] = { ...old, ...item,
          id: item.id || old.id || '',
          address: item.address || old.address || '',
          city: item.city || old.city || '' };
      } else {
        existing.set(key, stores.length);
        stores.push(item);
        added++;
      }
    });
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(stores));
    } catch (error) {
      console.error('店舗データ保存エラー:', error);
    }
    updateStoreCount();
    return added;
  }

  function loadSavedStores() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE_KEY) || '[]');
      if (Array.isArray(saved)) {
        stores = saved.filter(isStore).map(p => ({
          id: String(p.id || ''), name: String(p.name).trim(),
          city: String(p.city || ''), address: String(p.address || ''),
          category: inferStoreCategory(p),
          lat: Number(p.lat), lng: Number(p.lng)
        }));
      }
    } catch (error) {
      console.error('店舗データ読み込みエラー:', error);
    }
    updateStoreCount();
  }

  async function loadStoreCSV() {
    const sources = [
      ['./tochigi-convenience-stores.csv', 'コンビニ'],
      ['./tochigi_pokeca_stores_89_app_ready.csv', null]
    ];
    await Promise.all(sources.map(async ([file, fallbackCategory]) => {
      try {
        const response = await fetch(file, { cache: 'no-cache' });
        if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
        const items = parseCSV(await response.text()).map(p => ({
          ...p, category: p.category || fallbackCategory || ''
        })).filter(isStore);
        const added = addStores(items);
        console.log(file, '読込:', items.length, '追加:', added);
      } catch (error) {
        console.error('店舗CSV読み込みエラー:', error);
        const status = $('storeDataStatus');
        if (status) status.textContent =
          '一部の店舗CSVを読み込めませんでした。開発者ツールで確認してください。';
      }
    }));
  }

  function selectedStoreCategories() {
    return [...document.querySelectorAll('input[name="storeCategory"]:checked')]
      .map(input => input.value);
  }

  // v21.94: Compact summary always reflects the actual checkbox state.
  function updateStoreCategorySummary() {
    const all=document.querySelectorAll('input[name="storeCategory"]');
    const selected=selectedStoreCategories().length;
    const summary=$('storeCategorySummary');
    if(!summary)return;
    summary.textContent=selected===all.length
      ? '全'+all.length+'種類'
      : selected+' / '+all.length+'種類';
    summary.dataset.empty=selected===0?'true':'false';
  }

  function searchStores() {
    const area = norm(get('searchArea').value);
    const query = brandNorm(get('storeQuery').value);
    const output = get('storeResults');
    const selected = selectedStoreCategories();
    output.replaceChildren();

    if (!selected.length) {
      $('storeCategoryFold').open=true;
      output.textContent = '店舗カテゴリを1つ以上選択してください。';
      return;
    }
    if (!query && !area) {
      output.textContent = '地域または店舗名を入力してください。';
      return;
    }
    const matches = [...stores.filter(p=>!cloudStores.some(c=>storeKey(c)===storeKey(p))),...cloudStores].filter(p => {
      if (!selected.includes(inferStoreCategory(p))) return false;
      const shownName=globalThis.window?.TorecaStoreAliases?.name?.(p.name)||p.name;
      const name = norm(shownName);
      const brand = brandNorm(shownName);
      const city = norm(p.city);
      const address = norm(p.address);
      return (!query || brand.includes(query) || name.includes(query) || norm(inferStoreCategory(p)).includes(query)) &&
        (!area || city.includes(area) || address.includes(area) || name.includes(area));
    });
    const count = document.createElement('p');
    count.className = 'hint';
    count.textContent = `${matches.length}件の店舗が見つかりました。` +
      (matches.length > 150 ? ' 最初の150件を表示します。' : '');
    output.append(count);
    if (!matches.length) {
      const message = document.createElement('p');
      message.textContent = '該当店舗がありません。';
      output.append(message);
      return;
    }
    matches.slice(0, 150).forEach(p => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'store-result';
      const name = document.createElement('strong');
      name.textContent = globalThis.window?.TorecaStoreAliases?.name?.(p.name)||p.name;
      const detail = document.createElement('small');
      detail.textContent = [inferStoreCategory(p), p.city, p.address]
        .filter(Boolean).join(' · ');
      button.append(name, detail);
      button.addEventListener('click', () => {
        get('shop').value = globalThis.window?.TorecaStoreAliases?.name?.(p.name)||p.name;
        get('lat').value = p.lat.toFixed(6);
        get('lng').value = p.lng.toFixed(6);
        output.textContent = `選択済み：${globalThis.window?.TorecaStoreAliases?.name?.(p.name)||p.name}（${inferStoreCategory(p)}）`;
        if (map) map.setView([p.lat, p.lng], 17);
      });
      output.append(button);
    });
  }

  // ========================================
  // 店舗チェーン候補
  // ========================================

  const chainNames = [
    'セブンイレブン',
    'ファミリーマート',
    'ローソン',
    'ミニストップ',
    'TSUTAYA', 'GEO', 'ヨドバシカメラ', 'コジマ',
    'ヤマダデンキ', 'カードショップ'
  ];

  let chainDropdown = null;

  function closeChainDropdown() {
    if (chainDropdown) chainDropdown.hidden = true;
  }

  function showChainDropdown() {
    if (!chainDropdown) return;

    const input = get('storeQuery');
    const query = norm(input.value);
    chainDropdown.replaceChildren();
    if(!query){closeChainDropdown();return;}
    const names=[...new Set([...chainNames,...stores.map(row=>row.name),...cloudStores.map(row=>row.name)])];
    const options = names.filter(name =>
      norm(name).includes(query) ||
      (name === 'ファミリーマート' &&
       norm('ファミマ').includes(query)) ||
      (name === 'セブンイレブン' &&
       'seveneleven'.includes(query))
    );

    options.slice(0,60).forEach(name => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = name;
      button.className = 'product-result';

      button.addEventListener('click', () => {
        input.value = name;
        closeChainDropdown();
        searchStores();
      });

      chainDropdown.append(button);
    });

    chainDropdown.hidden = options.length === 0;
  }

  function initChainDropdown() {
    const input = get('storeQuery');
    const row = input.closest('.searchrow');
    if (!row) return;

    row.style.position = 'relative';

    chainDropdown = document.createElement('div');
    chainDropdown.id = 'chainDropdown';
    chainDropdown.className = 'product-dropdown';
    chainDropdown.hidden = true;
    row.append(chainDropdown);

    input.addEventListener('focus', showChainDropdown);
    input.addEventListener('click', showChainDropdown);
    input.addEventListener('input', showChainDropdown);

    input.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        closeChainDropdown();
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        closeChainDropdown();
        searchStores();
      }
    });

    document.addEventListener('pointerdown', event => {
      if (!row.contains(event.target)) {
        closeChainDropdown();
      }
    });
  }

  // ========================================
  // 店舗CSV入出力
  // ========================================

  function csvEscape(value) {
    const text = String(value ?? '');
    return /[",\r\n]/.test(text)
      ? '"' + text.replace(/"/g, '""') + '"'
      : text;
  }

  function exportStores() {
    if (!isDeveloper()) return;
    const lines = [
      'name,city,address,category,lat,lng',
      ...stores.map(p =>
        [p.name, p.city, p.address || '', inferStoreCategory(p), p.lat, p.lng]
          .map(csvEscape).join(',')
      )
    ];

    const blob = new Blob(
      ['\uFEFF' + lines.join('\r\n')],
      { type: 'text/csv;charset=utf-8' }
    );

    downloadBlob(blob, 'pokeca-tochigi-stores.csv');
  }

  async function importStores(event) {
    if (!isDeveloper()) return;
    const file = event.target.files?.[0];
    if (!file) return;

    try {
      if (file.size > 2000000) {
        throw new Error('CSVは2MB以下にしてください。');
      }

      const items = parseCSV(
        await file.text()
      ).filter(isStore);

      if (!items.length) {
        throw new Error('有効な店舗データがありません。');
      }

      if (confirm(`${items.length}件の店舗を取り込みますか？`)) {
        const added = addStores(items);
        alert(`${added}件を追加しました。`);
      }
    } catch (error) {
      alert(`CSV取込エラー：${error.message}`);
    }

    event.target.value = '';
  }

  function rememberStore() {
    if (!isDeveloper()) return;
    const latText = get('lat').value;
    const lngText = get('lng').value;

    const item = {
      name: get('shop').value.trim(),
      city: get('searchArea').value.trim(),
      category: 'コンビニ',
      lat: Number(latText),
      lng: Number(lngText)
    };

    if (
      !item.name ||
      latText === '' ||
      lngText === '' ||
      !isStore(item)
    ) {
      alert('正しい店舗名と位置情報を入力してください。');
      return;
    }

    const added = addStores([item]);

    alert(added
      ? '店舗一覧に保存しました。'
      : 'すでに登録されている店舗です。'
    );
  }

  // ========================================
  // JSON入出力
  // ========================================

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportReports() {
    downloadBlob(
      new Blob(
        [JSON.stringify(reports, null, 2)],
        { type: 'application/json' }
      ),
      'pokeca-reports.json'
    );
  }

  async function importReports(event) {
    const file = event.target.files?.[0];
    if (!file) return;

    try {
      const data = JSON.parse(await file.text());

      if (
        !Array.isArray(data) ||
        data.length > 10000 ||
        !data.every(validReport)
      ) {
        throw new Error('JSON形式が正しくありません。');
      }

      if (confirm(
        `${data.length}件の記録で現在のデータを置き換えますか？`
      )) {
        const previous = reports;
        reports = data.map(r => ({
          ...r,
          category: r.category === 'deck' ? 'deck' : 'pack'
        }));

        try {
          saveReports();
          render();
        } catch (error) {
          reports = previous;
          throw error;
        }
      }
    } catch (error) {
      alert('JSONファイルを読み込めませんでした。');
    }

    event.target.value = '';
  }

  // ========================================
  // 現在地
  // ========================================

  function locate() {
    if (!map) {
      alert('地図が読み込まれていません。');
      return;
    }

    if (!navigator.geolocation) {
      alert('位置情報に対応していません。');
      return;
    }

    navigator.geolocation.getCurrentPosition(
      position => {
        map.setView([
          position.coords.latitude,
          position.coords.longitude
        ], 15);
      },
      () => {
        alert('位置情報を取得できませんでした。');
      },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  }

  // ========================================
  // イベント登録
  // ========================================

  function bindAppNavigation() {
    appNavigationButtons().forEach(button => {
      button.addEventListener('click', () => {
        // A deliberate tap overrides any tab waiting for session recovery.
        restoreTabAfterAuth='';
        switchTab(button.dataset.tab);
        // Showing developer diagnostics must not dispatch an expensive browser
        // recheck on its own. Only the explicit "再確認" button starts Actions.
        if (button.dataset.tab === 'dev' && isDeveloper()) {
          loadLotteryDevResults();
        }
      });
    });
  }

  function bindEvents() {
    bindAppNavigation();

    get('period').addEventListener('change', renderAndFitMap);

    get('historyList').addEventListener('click', handleCard);
    get('mapList').addEventListener('click', handleCard);

    get('reportForm').addEventListener('submit', saveForm);

    get('cancelEdit').addEventListener('click', () => {
      formFor(null);
    });

    get('storeSelectAll').addEventListener('click', () => {
      document.querySelectorAll('input[name="storeCategory"]').forEach(input => { input.checked = true; });
      updateStoreCategorySummary();
    });
    get('storeClearAll').addEventListener('click', () => {
      document.querySelectorAll('input[name="storeCategory"]').forEach(input => { input.checked = false; });
      updateStoreCategorySummary();
    });
    document.querySelectorAll('input[name="storeCategory"]').forEach(input=>{
      input.addEventListener('change',updateStoreCategorySummary);
    });
    updateStoreCategorySummary();
    get('storeSearch').addEventListener('click', () => {
      closeChainDropdown();
      searchStores();
    });

    get('searchArea').addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        searchStores();
      }
    });

    get('storeRemember').addEventListener(
      'click', rememberStore
    );
    get('storeExport').addEventListener(
      'click', exportStores
    );
    get('storeImport').addEventListener(
      'change', importStores
    );

    get('export').addEventListener(
      'click', exportReports
    );
    get('import').addEventListener(
      'change', importReports
    );
    get('discordLogin').addEventListener('click',discordLogin);
    get('discordLogout').addEventListener('click',discordLogout);
    get('discordRoleCheck').addEventListener('click',checkDiscordRoleAccess);
    get('sharedRefresh').addEventListener('click',loadSharedReports);
    get('historySharedRefresh').addEventListener('click',loadSharedReports);
    get('mySharedList').addEventListener('click',handleCard);
    $('reportHistoryFold').addEventListener('toggle',()=>{
      if(!$('reportHistoryFold').open)return;
      render();
      renderMyShared();
      if(supabaseClient)loadSharedReports();
    });

    get('locate').addEventListener('click', locate);
  }



  // Match canonical products by genre and conservative, deterministic spelling.
  function catalogProductKey(name){
    return String(name||'').normalize('NFKC').toLocaleLowerCase('ja-JP')
      .replace(/[\s　・･._－（）()【】「」-]+/g,'');
  }
  function catalogProductIdentity(name,genre='pokemon'){
    return String(genre||'unknown')+'|'+catalogProductKey(name);
  }
  function catalogProductMatch(name,genre='pokemon'){
    if(!catalogProductKey(name))return null;
    return cloudProductIndex.get(catalogProductIdentity(name,genre))||null;
  }
  function catalogProductCanonicalName(name,genre='pokemon'){
    const clean=String(name||'').trim();
    return catalogProductMatch(clean,genre)?.name||clean;
  }
  function rebuildCatalogProductIndex(){
    const index=new Map(),byId=new Map();
    for(const product of cloudProducts){
      if(!product?.id||!product?.name)continue;
      byId.set(product.id,product);
      index.set(catalogProductIdentity(product.name,product.genre||'pokemon'),product);
    }
    for(const alias of cloudProductAliases){
      const target=byId.get(alias.product_id);
      if(!target||target.genre!==alias.genre)continue;
      const key=catalogProductIdentity(alias.alias_name,alias.genre);
      if(!index.has(key))index.set(key,target);
    }
    cloudProductIndex=index;
    cloudProductById=byId;
    lotteryMasterTerms=buildLotteryMasterTerms(byId);
  }

  function lotteryMasterKey(value){
    return catalogProductKey(String(value||'').normalize('NFKC')
      .replace(/[『』\[\]〈〉《》〔〕]/g,'').replace(/[‐‑‒–—−]/g,'-'));
  }

  function lotteryMasterParts(value){
    const codes=new Set();
    const text=String(value||'').normalize('NFKC')
      .replace(/(^|[^a-z0-9])((?:op|eb|prb|st)\s*[-‐‑–−]?\s*\d{1,3})(?![a-z0-9])/gi,
        (_,lead,code)=>{codes.add(lotteryMasterKey(code));return lead;});
    const name=lotteryMasterKey(text)
      .replace(/^(?:ポケモンカード(?:ゲーム)?(?:スカーレット&バイオレット|ソード&シールド|sv)?|onepiece(?:カード(?:ゲーム)?|cardgame)|ワンピースカード(?:ゲーム)?)/,'')
      .replace(/^(?:(?:mega)?(?:強化拡張パック|拡張パック|ハイクラスパック)|ブースターパック|エクストラブースター|exブースター)/,'');
    // Set codes stay part of the identity even when the site moves them
    // from the front of the product name to the end.
    return {shape:name?name+[...codes].sort().join(''):'',codes};
  }

  function lotteryMasterVariantTail(tail){
    return /^(?:vol\d|preciousbox|futuristicbox|カードセット|プレミアムデッキセット|スペシャルデッキセット|バトルコレクション)/.test(tail);
  }

  function buildLotteryMasterTerms(byId){
    const names=[...byId.values()].map(product=>({name:product.name,product,alias:false}));
    for(const row of cloudProductAliases){
      const product=byId.get(row.product_id);
      if(product&&product.genre===row.genre&&row.alias_name)
        names.push({name:row.alias_name,product,alias:true});
    }
    const groups=new Map();
    const productCodes=new Map();
    for(const term of names){
      term.key=lotteryMasterKey(term.name);
      const {shape,codes}=lotteryMasterParts(term.name);
      term.shape=shape;
      if(!productCodes.has(term.product.id))productCodes.set(term.product.id,new Set());
      for(const code of codes)productCodes.get(term.product.id).add(code);
      if(!term.shape)continue;
      const groupKey=(term.product.genre||'pokemon')+'|'+term.shape;
      if(!groups.has(groupKey))groups.set(groupKey,{approved:new Map(),plain:new Map()});
      term.group=groups.get(groupKey);
      if(term.alias||term.product.source!=='lottery_sync')term.group.approved.set(term.product.id,term.product);
      else if(term.key===term.shape)term.group.plain.set(term.product.id,term.product);
    }
    const terms=new Map();
    for(const term of names){
      let product=term.product;
      // Older imports can have a second row for the same spelling with a
      // series prefix. Only redirect exact equivalents, within their genre.
      if(product.source==='lottery_sync'&&!term.alias&&term.group){
        const {approved,plain}=term.group;
        const choices=approved.size?approved:plain;
        if(choices.size===1){
          const preferred=choices.values().next().value;
          if(preferred.category===product.category||
             !product.category||product.category==='unknown'||
             !preferred.category||preferred.category==='unknown')product=preferred;
        }
      }
      const genre=product.genre||'pokemon';
      for(const key of new Set([term.key,term.shape])){
        if(key)terms.set(genre+'|'+key+'|'+product.id,{key,genre,product,codes:productCodes.get(product.id)});
      }
    }
    return [...terms.values()];
  }

  function lotteryMasterMatches(value,genre,embedded=false){
    const text=lotteryMasterKey(value);
    if(!text)return {matches:new Map(),unresolved:false};
    const {shape,codes}=lotteryMasterParts(value);
    const reportedCodes=[...codes];
    const terms=lotteryMasterTerms.filter(term=>!genre||genre==='unknown'||term.genre===genre);
    const compatible=term=>!reportedCodes.length||!term.codes.size||reportedCodes.some(code=>term.codes.has(code));
    const exact=key=>new Map(terms.filter(term=>term.key===key&&compatible(term))
      .map(term=>[term.product.id,term.product]));
    const direct=exact(text);
    if(direct.size)return {matches:direct,unresolved:false};
    const equivalent=exact(shape);
    if(equivalent.size||!embedded)return {matches:equivalent,unresolved:false};
    const hits=[];
    for(const term of terms){
      const {key,product}=term;
      if(key.length<5&&!/^[ぁ-ゖァ-ヺ一-龯ー]{4,}$/.test(key))continue;
      if(/^(?:スペシャルデッキセット(?:mega)?|プレミアムデッキセット)$/.test(key))continue;
      for(let start=text.indexOf(key);start>=0;start=text.indexOf(key,start+key.length)){
        const end=start+key.length,tail=text.slice(end);
        if(/\d$/.test(key)&&/^\d/.test(tail))continue;
        hits.push({start,end,product,unresolved:lotteryMasterVariantTail(tail)||!compatible(term)});
      }
    }
    // A longer name can resolve a shorter match at the same position.
    // Independently mentioned products and unresolved editions still count.
    const distinct=hits.filter(hit=>!hits.some(other=>
      other.start<=hit.start&&other.end>=hit.end&&
      (other.start<hit.start||other.end>hit.end)));
    return {
      matches:new Map(distinct.filter(hit=>!hit.unresolved).map(hit=>[hit.product.id,hit.product])),
      unresolved:distinct.some(hit=>hit.unresolved)
    };
  }

  function resolveLotteryProductMaster(item){
    if(!item)return item;
    const genre=lotteryGenre(item);
    const original=String(item.product_name_original??item.product_name??'').trim();
    const manual=item.manual_card_product||(item.app_lottery&&!!original);
    const observed=manual?String(item.product_name||'').trim():original;
    const named=lotteryMasterMatches(observed,genre,!manual);
    const title=!manual&&!item.event_title_provisional&&
      (!item.external_url_unverified||item.official_event_title||item.manual_card_title)
      ? item.official_event_title||item.event_title : '';
    const fromTitle=lotteryMasterMatches(title,genre,true);
    if(named.matches.size===1&&fromTitle.matches.size===1){
      const observedMaster=named.matches.values().next().value;
      const titleKey=lotteryMasterKey(title),nameKey=lotteryMasterKey(observedMaster.name);
      const start=titleKey.indexOf(nameKey);
      if(!fromTitle.matches.has(observedMaster.id)&&start>=0&&
        lotteryMasterVariantTail(titleKey.slice(start+nameKey.length)))named.matches.clear();
    }
    const matches=new Map([...named.matches,...fromTitle.matches]);
    const needsReview=matches.size>1||named.unresolved||fromTitle.unresolved;
    if(matches.size!==1||needsReview){
      if(manual)return item;
      if(needsReview||(observed&&!lotteryMasterParts(observed).shape)){
        return {...item,product_name:'',product_name_original:original,
          catalog_product_ambiguous:needsReview};
      }
      return item;
    }
    const master=matches.values().next().value;
    return {...item,
      catalog_product_id:master.id,
      catalog_product_from_title:!named.matches.size,
      catalog_product_ambiguous:false,
      ...(!item.manual_card_genre&&genre==='unknown'?{review_category:master.genre}:{}),
      product_name_original:original,
      product_name:master.name};
  }

  function lpTrackerCanonicalStore(store){
    const canonical=globalThis.window?.TorecaStoreAliases?.resolve?.(store)||store;
    const known=[...lotteryItems.flatMap(lotteryStoreEntries),...cloudStores,...stores]
      .map(row=>globalThis.window?.TorecaStoreAliases?.resolve?.(row)||row);
    const matching=known.filter(row=>row.prefecture&&
      productNorm(row.name)===productNorm(canonical.name));
    const exact=matching.find(row=>row.prefecture===canonical.prefecture);
    const unique=new Map(matching.map(row=>[row.prefecture,row]));
    const match=exact||(unique.size===1?unique.values().next().value:null);
    return match?{name:match.name,prefecture:match.prefecture}:canonical;
  }

  let lpSearchMasterStores=[],lpSearchMasterUser='',lpSearchMasterAt=0,lpSearchMasterLoading=null;
  function lpSearchKind(input){
    if(input.matches('[data-lp-manual-store-pref]'))return 'prefecture';
    if(input.matches('[data-lp-manual-store-name]'))return 'store';
    if(input.dataset.searchKind)return input.dataset.searchKind;
    if(input.matches('[name="product_name"],#product,#cloudProductName')||
       /product|wishlist/i.test(input.id))return 'product';
    if(input.matches('[name="store_name"],[name="extra_store_name"],[data-lp-store-name],[data-lp-app-store-name],[data-lp-ext-store-name],#shop,#cloudStoreName')||
       /store|infoSales/i.test(input.id))return 'store';
    if(input.id==='searchArea')return 'area';
    return 'event';
  }
  function lpSearchStorePool(){
    const master=lpSearchMasterUser===(authUser?.id||'')?lpSearchMasterStores:[];
    const raw=[...master,...lotteryItems.flatMap(lotteryStoreEntries),
      ...cloudStores,...stores];
    const unique=new Map();
    for(const row of raw){
      if(!row?.name)continue;
      const canonical=globalThis.window?.TorecaStoreAliases?.resolve?.(row)||row;
      const name=String(canonical.name||'').trim(),prefecture=String(canonical.prefecture||'').trim();
      if(!name)continue;
      const key=productNorm(name)+'|'+prefecture;
      if(!unique.has(key))unique.set(key,{...row,name,prefecture});
    }
    return [...unique.values()];
  }
  async function lpSearchPrepare(input){
    if(lpSearchKind(input)!=='store'||!supabaseClient||!authUser||discordRoleAuthPending)return;
    const user=authUser.id;
    if(lpSearchMasterUser===user&&Date.now()-lpSearchMasterAt<90000)return;
    if(lpSearchMasterLoading)return lpSearchMasterLoading;
    lpSearchMasterLoading=(async()=>{
      try{
        const {data,error}=await supabaseClient.rpc('lottery_store_master_choices_v1');
        if(error)throw error;
        if(authUser?.id!==user||discordRoleAuthPending)return;
        lpSearchMasterStores=(Array.isArray(data?.masters)?data.masters:[])
          .filter(row=>row?.name&&!row.merged_into);
        lpSearchMasterUser=user;lpSearchMasterAt=Date.now();
      }catch(error){console.warn('検索用の店舗候補を読み込めませんでした:',error?.message||error);}
      finally{lpSearchMasterLoading=null;}
    })();
    return lpSearchMasterLoading;
  }
  function lpSearchSuggestions(input){
    const kind=lpSearchKind(input);
    if(kind==='prefecture')return LP_MANUAL_AREAS.map(value=>({value}));
    if(kind==='area'){
      const available=[...stores,...cloudStores];
      const regions=LP_PREFECTURES.filter(pref=>available.some(row=>String(row.address||'').startsWith(pref)));
      return [...new Set([...available.map(row=>row.city).filter(Boolean),...regions])]
        .map(value=>({value}));
    }
    const products=()=>{
      const genre=input.form?.elements.namedItem('review_category')?.value;
      return cloudProducts.filter(p=>!genre||genre==='unknown'||p.genre===genre).map(p=>({
        value:p.name,genre:p.genre,detail:lpProductDetailText(p),
        search:[p.reading,...cloudProductAliases.filter(a=>a.product_id===p.id)
          .map(a=>a.alias_name)].filter(Boolean).join(' ')
      }));
    };
    if(kind==='product')return products();
    let targeted=[];
    try{targeted=JSON.parse(input.closest('[data-search-store-options]')?.dataset.searchStoreOptions||'[]');}
    catch(_){}
    const storeChoices=[...targeted,...lpSearchStorePool()].map(row=>({
      value:row.name,prefecture:row.prefecture||'',
      detail:[row.prefecture,row.city,row.address].filter(Boolean).join(' · '),
      search:[row.name,row.prefecture,row.city,row.address].filter(Boolean).join(' ')
    }));
    if(kind==='store')return storeChoices;
    const events=lotteryItems.filter(item=>!item.event_title_provisional&&item.event_title)
      .map(item=>({value:item.event_title,detail:lotteryStoreEntries(item)
        .map(row=>row.name).join('・')}));
    return [...products(),...storeChoices,...events];
  }
  function lpSearchPrefectureInput(input){
    if(lpSearchKind(input)!=='store')return null;
    const row=input.closest('.lp-track-account-store,.lp-card-store-row,.lp-ext-store-row,.lp-app-store-row');
    if(row)return row.querySelector('[data-lp-manual-store-pref],[data-lp-store-prefecture],[data-lp-ext-store-pref],[data-lp-app-store-prefecture],[name="extra_store_prefecture"]');
    return input.name==='store_name'?input.form?.elements.namedItem('prefecture'):null;
  }
  function lpSearchSelect(input,choice){
    if(input.id==='searchArea')searchStores();
    const genre=input.name==='product_name'?input.form?.elements.namedItem('review_category'):null;
    if(genre?.value==='unknown'&&[...genre.options].some(option=>option.value===choice.genre)){
      genre.value=choice.genre;
      genre.dispatchEvent(new Event('change',{bubbles:true}));
    }
    const area=lpSearchPrefectureInput(input);
    if(area&&choice.prefecture){
      if(area.tagName!=='SELECT'||[...area.options].some(option=>option.value===choice.prefecture)){
        area.value=choice.prefecture;
        area.dispatchEvent(new Event('input',{bubbles:true}));
        area.dispatchEvent(new Event('change',{bubbles:true}));
      }
    }
  }
  function initSearchInputs(){
    globalThis.window?.TorecaSearchInputs?.init?.({
      normalize:productNorm,suggestions:lpSearchSuggestions,prepare:lpSearchPrepare,
      select:lpSearchSelect,
      clear(input){
        if(input.id==='storeQuery'||input.id==='searchArea')searchStores();
      }
    });
  }
  function fillCatalogProductInputs(){
    for(const [formId,listId] of [
      ['lpAppForm','lpAppCatalogProducts'],
      ['lpCardForm','lpCardCatalogProducts']
    ]){
      const form=$(formId),list=$(listId);
      if(!form||!list)continue;
      list.replaceChildren();
      const genre=form.elements.namedItem('review_category')?.value||'pokemon';
      const seen=new Set(),names=[];
      for(const product of cloudProducts)
        if((genre==='unknown'||product.genre===genre)&&product.name)names.push(product.name);
      for(const alias of cloudProductAliases)
        if((genre==='unknown'||alias.genre===genre)&&alias.alias_name)names.push(alias.alias_name);
      for(const name of names){
        if(seen.has(name))continue;
        seen.add(name);
        const option=document.createElement('option');
        option.value=name;list.append(option);
        if(seen.size>=500)break;
      }
    }
  }
  function normalizeCatalogProductInput(form){
    const input=form?.elements.namedItem('product_name');
    const genre=form?.elements.namedItem('review_category')?.value||'pokemon';
    if(!input?.value)return;
    const {matches}=lotteryMasterMatches(input.value,genre);
    if(matches.size!==1)return;
    const master=matches.values().next().value;
    input.value=master.name;
    const kind=form.elements.namedItem('product_type');
    if(kind && kind.value==='unknown' && ['pack','deck'].includes(master.category))
      kind.value=master.category;
  }
  // クラウドデータは端末のlocalStorageに混ぜない（削除後に復活させないため）。
  // 唯一の参照元はSupabase。旧CSVをunionして重複させない。
  function mergeCloudProducts() {
    const products=cloudProducts
      .filter(x=>x?.genre==='pokemon' && ['pack','deck'].includes(x.category))
      .map(x=>({
        id:x.id,name:x.name,category:x.category,reading:x.reading||'',
        date:x.release_date||'',price:x.price==null?'':String(x.price),
        tax:x.price_tax||''
      }));
    packs=products.filter(x=>x.category==='pack')
      .sort((x,y)=>productDateValue(y.date)-productDateValue(x.date));
    decks=products.filter(x=>x.category==='deck')
      .sort((x,y)=>productDateValue(y.date)-productDateValue(x.date));
  }

  async function loadCloudData() {
    if (!supabaseClient) return;
    const [p,s,aliases] = await Promise.all([
      supabaseClient.from('catalog_products').select('id,genre,category,name,name_key,source,reading,release_date,price,price_tax').order('created_at',{ascending:false}).limit(2000),
      supabaseClient.from('catalog_stores').select('id,name,category,city,address,lat,lng').order('created_at',{ascending:false}).limit(2000),
      supabaseClient.from('catalog_product_aliases').select('id,product_id,genre,alias_name,alias_key').limit(3000)
    ]);
    if (p.error || s.error) {
      const target=$('cloudAdminStatus');
      if(target && isDeveloper()) target.textContent='クラウド取得エラー：'+(p.error||s.error).message+'（SQL設定を確認）';
      return;
    }
    cloudProducts=p.data||[];
    if(aliases.error)console.warn('商品マスター別名の取得エラー:',aliases.error);
    cloudProductAliases=aliases.error?[]:(aliases.data||[]);
    rebuildCatalogProductIndex();
    cloudStores=(s.data||[]).filter(isStore).map(x=>({...x,lat:Number(x.lat),lng:Number(x.lng)}));
    mergeCloudProducts();updateStoreCount();renderCloudAdminLists();
    fillLotteryProductSuggestions();fillCatalogProductInputs();
    globalThis.window?.TorecaSearchInputs?.refresh?.();
    if(lotteryBaseItems.length)lpCloudApply();
    if (document.activeElement===$('product')) showProductDropdown();
    if (document.activeElement===$('mapProductSearch')) showMapProductDropdown();
    if ($('cloudAdminStatus')) $('cloudAdminStatus').textContent=`共有商品 ${cloudProducts.length}件・登録別名 ${cloudProductAliases.length}件・共有店舗 ${cloudStores.length}件`;
  }


  const LP_PRODUCT_GENRE_LABELS={
    pokemon:'ポケカ',onepiece:'ワンピース',yugioh:'遊戯王',unknown:'未分類'
  };
  const LP_PRODUCT_TYPE_LABELS={pack:'拡張パック',deck:'構築デッキ',unknown:'区分未確認'};
  let lpProductSimilarCache=[],lpProductSimilarFingerprint='',lpProductSimilarLimit=36;

  function lpProductDisplayLabel(product){
    const genre=LP_PRODUCT_GENRE_LABELS[product.genre]||'未分類';
    const type=LP_PRODUCT_TYPE_LABELS[product.category]||'区分未確認';
    return '【'+genre+' / '+type+'】'+product.name;
  }
  function lpProductDetailText(product){
    const date=product.release_date
      ? product.release_date.replace(/-/g,'/'):'発売日未登録';
    const price=product.price!==null&&product.price!==undefined
      ? Number(product.price).toLocaleString('ja-JP')+'円'+(product.price_tax||'')
      :'価格未登録';
    return (LP_PRODUCT_GENRE_LABELS[product.genre]||'未分類')+' ・ '+
      (LP_PRODUCT_TYPE_LABELS[product.category]||'区分未確認')+
      ' ・ '+date+' ・ '+price;
  }
  function lpProductSortItems(items){
    const sort=$('lpProductSort')?.value||'release-desc';
    return [...items].sort((a,b)=>{
      if(sort==='name-asc'||sort==='name-desc'){
        const comp=a.name.localeCompare(b.name,'ja-JP');
        return (sort==='name-desc'?-comp:comp)||a.id.localeCompare(b.id);
      }
      const dateA=a.release_date||'',dateB=b.release_date||'';
      // Undated products remain last for either release-date direction.
      if(!dateA&&dateB)return 1;
      if(!dateB&&dateA)return -1;
      if(dateA!==dateB)return sort==='release-asc'
        ? dateA.localeCompare(dateB) : dateB.localeCompare(dateA);
      return a.name.localeCompare(b.name,'ja-JP');
    });
  }
  function lpProductClearEditor(){
    const form=$('cloudProductForm');
    form?.reset();
    if($('cloudProductId'))$('cloudProductId').value='';
    if($('lpProductEditorMode'))$('lpProductEditorMode').textContent='';
    if($('lpProductEditorStatus'))$('lpProductEditorStatus').textContent='';
  }
  function lpProductEdit(item){
    const values={Id:item.id,Genre:item.genre||'pokemon',
      Category:item.category,Name:item.name,Reading:item.reading||'',
      Date:item.release_date||'',Price:item.price??'',Tax:item.price_tax||''};
    for(const [field,value] of Object.entries(values)){
      const input=$('cloudProduct'+field);
      if(input)input.value=value;
    }
    const fold=$('lpProductEditorFold');
    if(fold)fold.open=true;
    if($('lpProductEditorMode'))$('lpProductEditorMode').textContent='（編集：'+item.name+'）';
    if($('lpProductEditorStatus'))$('lpProductEditorStatus').textContent='登録済みの商品を編集中です。';
    try{fold?.scrollIntoView({block:'start',behavior:'smooth'});}catch(_){}
  }
  function lpProductCanMerge(source,target){
    if(!source||!target||source.id===target.id)return false;
    if(source.genre!==target.genre)return false;
    if(source.category!=='unknown'&&target.category!=='unknown'&&
       source.category!==target.category)return false;
    // Historic issues with the same short title are distinct products.
    if(source.release_date&&target.release_date&&source.release_date!==target.release_date)return false;
    return true;
  }
  async function lpProductMerge(source,target){
    const status=$('lpProductMergeStatus');
    if(!lpProductCanMerge(source,target)){
      if(status)status.textContent='⚠ ジャンル・商品区分・発売日が矛盾する商品は統合できません。';
      return;
    }
    const summary='【統合する旧商品】\n'+source.name+'\n'+lpProductDetailText(source)+
      '\n\n【残す正式商品】\n'+target.name+'\n'+lpProductDetailText(target)+
      '\n\n元の商品名は別名として残します。元に戻す操作はありません。統合しますか？';
    if(!confirm(summary))return;
    if(status)status.textContent='商品マスターを統合しています…';
    const {data,error}=await supabaseClient.rpc('catalog_product_merge_v1',
      {p_source_id:source.id,p_target_id:target.id});
    if(error||data?.success!==true){
      if(status)status.textContent='⚠ 統合できませんでした：'+(error?.message||'保存結果を確認できません');
      return;
    }
    if(status)status.textContent='✅ 「'+source.name+'」を「'+target.name+'」に統合しました。';
    await loadCloudData();
  }
  function lpProductCompareName(name){
    return catalogProductKey(name)
      .replace(/^(?:ポケモンカードゲーム|ワンピースカードゲーム|onepieceカードゲーム)/,'')
      .replace(/^mega(?=拡張パック|スペシャルデッキセット)/,'');
  }
  function lpProductSimilarity(left,right){
    if(!lpProductCanMerge(left,right))return 0;
    const a=lpProductCompareName(left.name),b=lpProductCompareName(right.name);
    if(a===b)return 1;
    // Never suggest obviously distinct character, element or edition variants.
    if((a.endsWith('マスター')&&b.endsWith('マスター'))||
      (a.includes('ハーフデッキ')&&b.includes('ハーフデッキ'))||
      (a.includes('ハイクラスデッキ')&&b.includes('ハイクラスデッキ'))||
      (a.includes('ビルドセット')&&b.includes('ビルドセット')))return 0;
    const editionName=t=>(t.match(/スターターセット(vmax|v)(?![a-z])/i)||[])[1]||'';
    if(editionName(a)!==editionName(b)&&(editionName(a)||editionName(b)))return 0;
    if(a.includes('プラス')!==b.includes('プラス'))return 0;
    // The nine different Pokemon card sets must not be suggested as one.
    const suffixMarker='カードセット';
    if(a.includes(suffixMarker)&&b.includes(suffixMarker)){
      const aa=a.split(suffixMarker).pop(),bb=b.split(suffixMarker).pop();
      if(aa.length>3&&bb.length>3&&
         !aa.includes(bb)&&!bb.includes(aa)&&aa!==bb)return 0;
    }
    if(a.length<6||b.length<6)return 0;
    const shorter=a.length<=b.length?a:b,longer=a.length>b.length?a:b;
    const ratio=shorter.length/longer.length;
    // A tiny shared base name is not enough for an edition, special box,
    // starter set, bundle or element variant to be the same product.
    if(ratio<.67)return 0;
    if((/preciousbox|futuristicbox|プレシャスbox/i.test(a))!==
       (/preciousbox|futuristicbox|プレシャスbox/i.test(b)))return 0;
    const edition=t=>(t.match(/(?:第[0-9一二三四五六七八九十]+弾|'?[0-9]{2,4}(?:年発売)?)/)||[])[0]||'';
    if(edition(a)!==edition(b) && (edition(a)||edition(b)))return 0;
    const deckSeries=t=>(t.match(/^(?:gx|ex|v)(?=スタートデッキ)/i)||[])[0]||'';
    if(deckSeries(a)!==deckSeries(b)&&(deckSeries(a)||deckSeries(b)))return 0;
    let common=0;while(common<Math.min(a.length,b.length)&&a[common]===b[common])common++;
    const suffixA=a.slice(common),suffixB=b.slice(common);
    if(suffixA&&suffixB&&suffixA!==suffixB&&
       suffixA.length<=3&&suffixB.length<=3)return 0;
    const overlap=longer.includes(shorter)&&shorter.length>=8
      ? .83+.15*ratio:0;
    const grams=str=>{
      const count=new Map();
      for(let i=0;i<str.length-1;i++){
        const key=str.slice(i,i+2);
        count.set(key,(count.get(key)||0)+1);
      }
      return count;
    };
    const ag=grams(a),bg=grams(b);
    let shared=0;
    for(const [key,n] of ag)shared+=Math.min(n,bg.get(key)||0);
    const dice=2*shared/(Math.max(1,a.length-1)+Math.max(1,b.length-1));
    // Short names that occur in several unrelated sets remain suggestions
    // only with very strong overlap. No automatic writes happen here.
    return Math.max(overlap,dice);
  }
  function lpProductSimilarPairs(){
    const key=cloudProducts.map(p=>[p.id,p.genre,p.category,p.name,p.release_date].join('|')).join('\u001f');
    if(key===lpProductSimilarFingerprint)return lpProductSimilarCache;
    const pairs=[];
    for(let i=0;i<cloudProducts.length;i++){
      for(let j=i+1;j<cloudProducts.length;j++){
        const a=cloudProducts[i],b=cloudProducts[j];
        if(!lpProductCanMerge(a,b))continue;
        const score=lpProductSimilarity(a,b);
        if(score>=.79)pairs.push({a,b,score});
      }
    }
    pairs.sort((x,y)=>y.score-x.score||
      x.a.name.localeCompare(y.a.name,'ja-JP'));
    lpProductSimilarCache=pairs;
    lpProductSimilarFingerprint=key;
    return pairs;
  }
  function lpProductRenderSimilar(){
    const root=$('lpProductSimilarList'),count=$('lpProductSimilarCount');
    if(!root)return;
    const pairs=lpProductSimilarPairs();
    if(count)count.textContent='（'+pairs.length+'組）';
    root.replaceChildren();
    if(!pairs.length){
      const p=document.createElement('p');p.className='hint';
      p.textContent='現在、統合候補はありません。';root.append(p);
    }
    for(const item of pairs.slice(0,lpProductSimilarLimit)){
      const row=document.createElement('div');row.className='lp-product-similar-item';
      for(const [pos,p] of [[1,item.a],[2,item.b]]){
        const title=document.createElement('strong');
        title.textContent=pos+'：'+p.name;
        const detail=document.createElement('small');
        detail.textContent=lpProductDetailText(p);
        row.append(title,detail);
      }
      const actions=document.createElement('div');
      actions.className='lp-product-similar-actions';
      for(const [label,source,target] of [
        ['①を残して統合',item.b,item.a],['②を残して統合',item.a,item.b]
      ]){
        const btn=document.createElement('button');btn.type='button';
        btn.textContent=label;
        btn.addEventListener('click',()=>void lpProductMerge(source,target));
        actions.append(btn);
      }
      row.append(actions);root.append(row);
    }
    const more=$('lpProductSimilarMore');
    if(more){
      more.hidden=pairs.length<=lpProductSimilarLimit;
      more.textContent='さらに候補を表示（残り'+Math.max(0,pairs.length-lpProductSimilarLimit)+'組）';
    }
  }
  function lpProductFillMergeSources(){
    const source=$('lpProductMergeSource'),target=$('lpProductMergeTarget');
    if(!source||!target)return;
    const selected=source.value;
    const search=productNorm($('lpProductMergeSearch')?.value||'');
    source.replaceChildren();
    source.add(new Option('統合する商品を選択',''));
    const items=lpProductSortItems(cloudProducts).filter(p=>
      !search||productNorm(p.name+' '+p.reading).includes(search));
    for(const p of items)source.add(new Option(lpProductDisplayLabel(p),p.id));
    if(items.some(p=>p.id===selected))source.value=selected;
    lpProductFillMergeTargets();
  }
  function lpProductFillMergeTargets(){
    const source=$('lpProductMergeSource'),target=$('lpProductMergeTarget');
    if(!source||!target)return;
    const chosen=target.value;
    const current=cloudProducts.find(p=>p.id===source.value);
    target.replaceChildren();
    target.add(new Option('正式商品を選択',''));
    if(current){
      for(const p of lpProductSortItems(cloudProducts)){
        if(lpProductCanMerge(current,p))
          target.add(new Option(lpProductDisplayLabel(p),p.id));
      }
    }
    target.disabled=!current;
    if([...target.options].some(x=>x.value===chosen))target.value=chosen;
  }
  function renderCloudAdminLists(){
    if(!isDeveloper())return;
    const root=$('cloudProductList');
    if(root){
      const genre=$('lpProductGenreFilter')?.value||'all';
      const query=productNorm($('cloudProductSearch')?.value||'');
      const aliasesByProduct=new Map();
      for(const alias of cloudProductAliases){
        if(!aliasesByProduct.has(alias.product_id))aliasesByProduct.set(alias.product_id,[]);
        aliasesByProduct.get(alias.product_id).push(alias);
      }
      const selected=lpProductSortItems(cloudProducts.filter(p=>
        (genre==='all'||p.genre===genre) &&
        (!query||productNorm([
          p.name,p.reading,
          ...(aliasesByProduct.get(p.id)||[]).map(x=>x.alias_name)
        ].join(' ')).includes(query))));
      const counter=$('cloudProductCount');
      if(counter)counter.textContent='全'+cloudProducts.length+'商品・表示'+selected.length+
        '商品'+(genre==='all'?'':'（'+(LP_PRODUCT_GENRE_LABELS[genre]||'未分類')+'）');
      const status=$('lpProductMasterStatus');
      if(status)status.textContent='共有商品 '+cloudProducts.length+'件 / 別名 '+
        cloudProductAliases.length+'件。発売日未登録の商品は発売日順の最後に表示します。';
      const frag=document.createDocumentFragment();
      for(const item of selected){
        const card=document.createElement('article');
        card.className='cloud-admin-item lp-product-master-card';
        const title=document.createElement('strong');
        title.className='lp-product-master-title';title.textContent=item.name;
        const info=document.createElement('div');
        info.className='lp-product-master-meta';info.textContent=lpProductDetailText(item);
        card.append(title,info);
        const aliases=aliasesByProduct.get(item.id)||[];
        if(aliases.length){
          const a=document.createElement('small');
          a.className='lp-product-alias-count';
          a.textContent='登録別名 '+aliases.length+'件';
          card.append(a);
        }
        const actions=document.createElement('div');
        actions.className='lp-product-master-actions';
        for(const [name,callback] of [
          ...(window.TorecaPokemonCards?.hasProduct?.(item.id)
            ? [['収録カード',()=>window.TorecaPokemonCards.open(item.id)]] : []),
          ['編集',()=>lpProductEdit(item)],
          ['別名登録',()=>void addCloudProductAlias(item)],
          ...(aliases.length?[['別名削除',()=>void removeCloudProductAlias(item,aliases)]]:[]),
          ['削除',()=>void deleteCloudItem('Product',item)]
        ]){
          const button=document.createElement('button');
          button.type='button';button.textContent=name;
          button.addEventListener('click',callback);
          actions.append(button);
        }
        card.append(actions);frag.append(card);
      }
      if(!selected.length){
        const empty=document.createElement('p');
        empty.className='hint';empty.textContent='条件に一致する商品はありません。';
        frag.append(empty);
      }
      root.replaceChildren(frag);
      if($('lpProductSimilarFold')?.open)lpProductRenderSimilar();
      if($('lpProductManualMergeFold')?.open)lpProductFillMergeSources();
    }
    const storeRoot=$('cloudStoreList');
    if(storeRoot){
      const frag=document.createDocumentFragment();
      for(const item of cloudStores){
        const row=document.createElement('div');
        row.className='cloud-admin-item';
        const title=document.createElement('span');
        title.textContent=item.name+'（'+(item.city||'地域未設定')+'）';
        const edit=document.createElement('button');edit.type='button';
        edit.textContent='編集';
        edit.addEventListener('click',()=>{
          const values={Id:item.id,Name:item.name,Category:item.category,
            City:item.city||'',Address:item.address||'',Lat:item.lat,Lng:item.lng};
          for(const [field,value] of Object.entries(values))
            if($('cloudStore'+field))$('cloudStore'+field).value=value;
          $('cloudStoreForm')?.scrollIntoView({behavior:'smooth',block:'start'});
        });
        const remove=document.createElement('button');remove.type='button';
        remove.textContent='削除';
        remove.addEventListener('click',()=>void deleteCloudItem('Store',item));
        row.append(title,edit,remove);frag.append(row);
      }
      storeRoot.replaceChildren(frag);
    }
  }

  async function addCloudProductAlias(item){
    if(!isDeveloper()||!supabaseClient)return;
    const raw=prompt('「'+item.name+'」に統一する別名を入力してください。');
    if(raw===null)return;
    const alias=raw.trim();
    if(alias.length<2||alias.length>200){
      alert('別名は2〜200文字で入力してください。');return;
    }
    const previous=catalogProductMatch(alias,item.genre);
    if(previous){
      if(previous.id===item.id){
        alert('すでにこの商品マスターに紐づいています。');return;
      }
      if(!confirm('「'+previous.name+'」は別の商品マスターとして存在します。\n'+
        'この商品を「'+item.name+'」へ統合しますか？\n'+
        '旧商品名は別名として残し、重複マスターは1件にまとめます。'+
        'ジャンルや商品区分が矛盾する場合は統合しません。'))return;
      const {error}=await supabaseClient.rpc('catalog_product_merge_v1',{
        p_source_id:previous.id,p_target_id:item.id
      });
      if(error){alert('統合失敗：'+error.message);return;}
      await loadCloudData();
      alert('「'+previous.name+'」を「'+item.name+'」に統合しました。');
      return;
    }
    const {error}=await supabaseClient.from('catalog_product_aliases')
      .insert({product_id:item.id,genre:item.genre,alias_name:alias});
    if(error){alert('別名登録失敗：'+error.message);return;}
    await loadCloudData();
    alert('別名「'+alias+'」を「'+item.name+'」に紐づけました。');
  }

  async function removeCloudProductAlias(item,aliases){
    if(!isDeveloper()||!supabaseClient||!aliases.length)return;
    const options=aliases.map((a,i)=>(i+1)+'. '+a.alias_name).join('\n');
    const choice=prompt('「'+item.name+'」の削除する別名番号を入力してください。\n'+options);
    if(choice===null)return;
    const index=Number(choice)-1,alias=aliases[index];
    if(!Number.isInteger(index)||!alias){alert('番号が正しくありません。');return;}
    if(!confirm('別名「'+alias.alias_name+'」の紐づけを解除しますか？\n元の商品マスターは残ります。'))return;
    const {data,error}=await supabaseClient.from('catalog_product_aliases')
      .delete().eq('id',alias.id).select('id');
    if(error||!data?.some(x=>x.id===alias.id)){
      alert('別名を削除できませんでした：'+(error?.message||'更新を確認できません'));
      return;
    }
    await loadCloudData();
  }

  async function deleteCloudItem(kind,item) {
    if(!isDeveloper()||!supabaseClient)return;
    if(!confirm(`「${item.name}」を共有データから削除しますか？`))return;
    const table=kind==='Product'?'catalog_products':'catalog_stores';
    const {error}=await supabaseClient.from(table).delete().eq('id',item.id);
    if(error) return alert('削除失敗：'+error.message);
    await loadCloudData();
  }

  async function saveCloudItem(kind,event) {
    event.preventDefault();
    if(!isDeveloper()||!supabaseClient) return alert('開発者としてDiscordログインしてください。');
    const product=kind==='Product';
    const id=$('cloud'+kind+'Id').value;
    const value=field=>$('cloud'+kind+field).value.trim();
    let payload;
    if(product) {
      payload={genre:value('Genre'),category:value('Category'),name:value('Name'),reading:value('Reading'),release_date:value('Date')||null,price:value('Price')===''?null:Number(value('Price')),price_tax:value('Tax')};
    } else {
      payload={name:value('Name'),category:value('Category'),city:value('City'),address:value('Address'),lat:Number(value('Lat')),lng:Number(value('Lng'))};
      if(!isStore(payload))return alert('緯度・経度を確認してください（現在は栃木周辺の範囲に対応）。');
    }
    const table=product?'catalog_products':'catalog_stores';
    const query=id?supabaseClient.from(table).update(payload).eq('id',id):supabaseClient.from(table).insert(payload);
    const {error}=await query;
    if(error)return alert('保存失敗：'+error.message);
    $('cloud'+kind+'Form').reset();$('cloud'+kind+'Id').value='';
    if(product)lpProductClearEditor();
    await loadCloudData();
    if(product){
      if($('lpProductEditorFold'))$('lpProductEditorFold').open=false;
      if($('lpProductMasterStatus'))$('lpProductMasterStatus').textContent=
        '✅ 商品「'+payload.name+'」を保存しました。';
    }else alert('全ユーザー共通データに保存しました。');
  }

  function initCloudAdmin() {
    for(const kind of ['Product','Store']) {
      $('cloud'+kind+'Form').addEventListener('submit',e=>saveCloudItem(kind,e));
      $('cloud'+kind+'Cancel').addEventListener('click',()=>{
        $('cloud'+kind+'Form').reset();$('cloud'+kind+'Id').value='';
        if(kind==='Product'){lpProductClearEditor();$('lpProductEditorFold').open=false;}
      });
    }
    $('cloudProductSearch')?.addEventListener('input',renderCloudAdminLists);
    $('lpProductGenreFilter')?.addEventListener('change',renderCloudAdminLists);
    $('lpProductSort')?.addEventListener('change',renderCloudAdminLists);
    $('lpProductSimilarFold')?.addEventListener('toggle',event=>{
      if(event.currentTarget.open)lpProductRenderSimilar();
    });
    $('lpProductSimilarMore')?.addEventListener('click',()=>{
      lpProductSimilarLimit+=36;lpProductRenderSimilar();
    });
    $('lpProductManualMergeFold')?.addEventListener('toggle',event=>{
      if(event.currentTarget.open)lpProductFillMergeSources();
    });
    $('lpProductMergeSearch')?.addEventListener('input',lpProductFillMergeSources);
    $('lpProductMergeSource')?.addEventListener('change',lpProductFillMergeTargets);
    $('lpProductMergeExecute')?.addEventListener('click',()=>{
      const source=cloudProducts.find(p=>p.id===$('lpProductMergeSource')?.value);
      const target=cloudProducts.find(p=>p.id===$('lpProductMergeTarget')?.value);
      void lpProductMerge(source,target);
    });
    $('cloudUseSelectedStore').addEventListener('click',()=>{
      const lat=Number($('lat')?.value),lng=Number($('lng')?.value);
      if(!Number.isFinite(lat)||!Number.isFinite(lng)||!lat||!lng) return alert('登録画面で店舗を選択してからお試しください。');
      $('cloudStoreLat').value=lat;$('cloudStoreLng').value=lng;
      if($('shop')?.value) $('cloudStoreName').value=$('shop').value;
    });
  }


  // アプリ設定（全ユーザー共通の端末内テーマ設定）
  function initAppTheme() {
    const key = 'pokeca-app-theme-v1';
    const root = document.documentElement;
    const select = document.getElementById('appThemeChoice');
    const panel = document.getElementById('appSettingsPanel');
    const backdrop = document.getElementById('appSettingsBackdrop');
    const open = document.getElementById('appSettingsOpen');
    const close = document.getElementById('appSettingsClose');
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    let choice = 'system';
    try { choice = localStorage.getItem(key) || 'system'; } catch (_) {}
    if (!['system','light','dark'].includes(choice)) choice = 'system';
    select.value = choice;
    const apply = () => {
      const dark = choice === 'dark' || (choice === 'system' && media.matches);
      root.dataset.theme = dark ? 'dark' : 'light';
      document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0d1524' : '#2563eb');
    };
    select.addEventListener('change', () => { choice = select.value; try { localStorage.setItem(key, choice); } catch (_) {} apply(); });
    if (media.addEventListener) media.addEventListener('change', apply);
    else if (media.addListener) media.addListener(apply);
    // Avoid programmatic focus of native select: it may pop up on iPhone.
    function toggle(show) {
      panel.hidden = !show;
      backdrop.hidden = !show;
      const target = show ? close : open;
      try { target.focus({preventScroll:true}); }
      catch (_) { target.focus(); }
    }
    open.addEventListener('click', () => toggle(true));
    close.addEventListener('click', () => toggle(false));
    backdrop.addEventListener('click', () => toggle(false));
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && !panel.hidden) toggle(false); });
    apply();
  }


  // ========================================
  // LivePocket 抽選一覧（既存の地図とは独立）
  // ========================================
  const LP_JSON_URL = './livepocket_public.json';
  const LP_OTHER_JSON_URL = './other_lottery_public.json';
  const LP_RAW_CATALOG = 'https://raw.githubusercontent.com/ttttt-9554/pokeca-map/main/';
  const LP_DISCORD_INTAKE_TABLE = 'lottery_discord_intake_v1';
  const LP_EXT_OVERRIDE_TABLE = 'lottery_external_event_overrides';
  let lpExtOverrides = new Map();
  let lpExtReady = false,lpExtError='',lpExtLastFetch=0,lpExtLoading=null;
  let lpExtEditing='',lpExtBusy=false,lpExtListLimit=80;
  let lpExtScheduleInitial={};
  const LP_PAGE_SIZE = 50;
  const LP_REFRESH_MS = 5 * 60 * 1000;
  const LP_PREFECTURES = [
    '北海道','青森県','岩手県','宮城県','秋田県','山形県','福島県',
    '茨城県','栃木県','群馬県','埼玉県','千葉県','東京都','神奈川県',
    '新潟県','富山県','石川県','福井県','山梨県','長野県','岐阜県','静岡県','愛知県','三重県',
    '滋賀県','京都府','大阪府','兵庫県','奈良県','和歌山県',
    '鳥取県','島根県','岡山県','広島県','山口県',
    '徳島県','香川県','愛媛県','高知県',
    '福岡県','佐賀県','長崎県','熊本県','大分県','宮崎県','鹿児島県','沖縄県'
  ];
  // 「全国」は47県の別名ではなく、任意の都道府県の抽選に一致する範囲。
  const LP_NATIONWIDE = '全国';
  const LP_MANUAL_AREAS = [...LP_PREFECTURES,LP_NATIONWIDE];
  let lotteryItems = [];
  let lotteryBaseItems = [];
  const LP_CLOUD_TABLE = 'livepocket_event_overrides';
  let lpCloudOverrides = new Map();
  const LP_LOCATION_TABLE = 'livepocket_location_overrides';
  let lpLocationOverrides = new Map();
  let lpLocationReady = false, lpLocationLoading = null;
  let lpLocationLastFetch = 0, lpLocationError = '';
  let lpLocationBusy = false, lpLocationEditing = '';
  let lpLocationFilter = 'all', lpLocationSearch = '', lpLocationLimit = 60;
  let lpCloudReady = false;
  let lpCloudLastFetch = 0;
  let lpCloudLoading = null;
  let lpCloudError = '';
  let lotteryLastFetch = 0;
  let lotteryLoading = null;
  const lotteryPublicCatalogs = new Map();
  let lotteryDiscordIntake = [], lotteryDiscordIntakeLoading = null;
  let lotteryVisibleLimit = LP_PAGE_SIZE;
  let lotteryTimer = null;
  let lotteryCountdownTimer = null;

  // External event references may use any ordinary website except X/Twitter.
  // Do not permit unsafe schemes, X redirect hosts, embedded credentials, etc.
  function safeLotteryUrl(value) {
    if(typeof value!=='string'||value.length<12||value.length>2000||
       /[\\\s\u0000-\u001f]/.test(value))return false;
    try{
      const link=new URL(value);
      const host=link.hostname.toLowerCase().replace(/\.$/,'');
      if(!['https:','http:'].includes(link.protocol) || link.username ||
         link.password || !/^([a-z0-9-]+\.)+[a-z0-9-]+$/.test(host) ||
         !['','80','443'].includes(link.port) ||
         host.endsWith('.local')||host.endsWith('.internal')||
         host.endsWith('.localhost'))return false;
      return !['x.com','twitter.com','t.co','fxtwitter.com',
        'vxtwitter.com','fixupx.com'].some(x=>host===x||host.endsWith('.'+x));
    }catch(_){return false;}
  }

  function isLivePocketEventUrl(url) {
    return typeof url==='string' &&
      /^https:\/\/livepocket\.jp\/e\/[a-zA-Z0-9_-]{4,64}\/?$/.test(url);
  }

  function lotterySite(item) {
    if(item?.app_lottery)return item.manual_registration_method==='in_store'
      ? lotteryStoreEntries(item)[0]?.name||String(item.store_name||'店頭応募')
      : String(item.app_lottery_name||'アプリ抽選');
    if(isLivePocketEventUrl(item?.url))return 'LivePocket';
    const site=String(item?.source_site||'').trim();
    if(site)return site;
    try{return new URL(item.url).hostname;}catch(_){return '外部サイト';}
  }

  // Canonical names are computed at read time: never overwrite public sources,
  // account-entry audit history, or saved edits merely because a master merges.
  function lotteryCanonicalStore(store,prefecture='') {
    return globalThis.window?.TorecaStoreAliases?.resolve?.(store,prefecture)||
      (typeof store==='string'
        ?{name:String(store).trim(),prefecture:String(prefecture||'').trim()}
        :{name:String(store?.name||'').trim(),prefecture:String(store?.prefecture||prefecture||'').trim()});
  }
  function lotteryCanonicalStores(stores) {
    return globalThis.window?.TorecaStoreAliases?.canonicalizeStores?.(stores)||stores;
  }
  function lotteryStoreEntries(item) {
    const raw = Array.isArray(item?.stores) ? item.stores : [];
    const entries = raw.filter(x => x && typeof x.name === 'string' && x.name.trim())
      .map(x => ({name:x.name.trim(),prefecture:String(x.prefecture||'').trim()}));
    if(entries.length)
      return globalThis.window?.TorecaStoreAliases?.canonicalizeStores?.(entries)||entries;
    if(item?.store_name){
      const stores=[{name:String(item.store_name),prefecture:String(item.prefecture||'')}];
      return globalThis.window?.TorecaStoreAliases?.canonicalizeStores?.(stores)||stores;
    }
    return [];
  }

  function lotteryPrefectures(item) {
    const names = new Set(lotteryStoreEntries(item).map(s => s.prefecture).filter(Boolean));
    if (!names.size && item.prefecture) names.add(item.prefecture);
    return [...names];
  }

  function lotteryRegionAllowed(item) {
    return !!item && lotteryPrefectures(item).some(globalThis.TorecaLotteryRegions.includesArea);
  }

  function lotteryDate(value, endOfDay=false) {
    if (!value) return NaN;
    if (typeof value==='string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const day=new Date(value+'T00:00:00Z');
      if(!Number.isFinite(+day)||day.toISOString().slice(0,10)!==value)return NaN;
      // Compare calendar-only periods in Japan without inventing a displayed time.
      return Date.parse(value+(endOfDay?'T23:59:59.999+09:00':'T00:00:00+09:00'));
    }
    const time = Date.parse(value);
    return Number.isFinite(time) ? time : NaN;
  }

  // A finished application is historical, not a manual-review task.
  // The public catalog deliberately preserves administrator overrides in
  // Supabase; some published deadlines are blank even though an administrator
  // already verified and corrected them. Use the effective deadline first.
  function lpApplicationExpired(url, diagnosticEnd='', now=Date.now()) {
    const corrected=lpCardOverrides.get(url);
    if(Array.isArray(corrected?.edited_fields) &&
       corrected.edited_fields.includes('application_end_at')){
      // An explicitly cleared deadline is unknown: never resurrect an older
      // public or diagnostic date in a developer's manual-review queue.
      const manualEnd=lotteryDate(corrected.application_end_at,true);
      return Number.isFinite(manualEnd)&&manualEnd<=now;
    }
    const effective=lotteryItems.find(item=>item.url===url);
    const publicItem=lotteryBaseItems.find(item=>item.url===url);
    const correctedEnd=lotteryDate(effective?.application_end_at ?? publicItem?.application_end_at,true);
    const end=Number.isFinite(correctedEnd)?correctedEnd:lotteryDate(diagnosticEnd,true);
    return Number.isFinite(end)&&end<=now;
  }

  // v21.20: NEW lasts 24 hours after this URL was first registered.
  // Never infer newness from Discord message time: old URLs may be reposted.
  const LP_NEW_WINDOW_MS = 24 * 60 * 60 * 1000;
  function lotteryIsNew(item, now = Date.now()) {
    if (!item || typeof item.first_detected_at !== 'string') return false;
    const detectedAt = lotteryDate(item.first_detected_at);
    return Number.isFinite(detectedAt) && detectedAt <= now &&
      now - detectedAt < LP_NEW_WINDOW_MS;
  }

  function ensureLotteryNewBadgeStyle() {
    if (document.getElementById('lpNewBadgeStyle')) return;
    const sheet = document.createElement('style');
    sheet.id = 'lpNewBadgeStyle';
    sheet.textContent = '.lp-new-badge{display:inline-flex;align-items:center;' +
      'padding:3px 9px;border-radius:999px;background:#ffe58f;color:#523600;' +
      'font-size:12px;font-weight:900;letter-spacing:.07em;' +
      'border:1px solid #edb94c;line-height:1.5;white-space:nowrap}';
    document.head.appendChild(sheet);
  }

  function lotteryState(item, now = Date.now()) {
    // Manual-confirmed unavailable pages are never labelled "受付中".
    // Keep them in the "すべて" list and preserve saved lottery history.
    if (item.manual_page_unavailable === true || item.app_lottery_hidden === true ||
      item.manual_card_hidden === true) return 'unavailable';
    const end = lotteryDate(item.application_end_at,true);
    const start = lotteryDate(item.application_start_at);
    if (Number.isFinite(end) && now > end) return 'closed';
    if (Number.isFinite(start) && now < start) return 'upcoming';
    if (Number.isFinite(start) && Number.isFinite(end) && now >= start && now <= end) return 'open';
    // 終了日時のみが判明していても、開始を確認できなければ受付中と断定しない。
    return 'unknown';
  }

  function lotteryJapaneseDate(value) {
    const time = lotteryDate(value);
    if (!Number.isFinite(time)) return '';
    if(/^\d{4}-\d{2}-\d{2}$/.test(value))return value.replaceAll('-','/');
    return new Intl.DateTimeFormat('ja-JP',{
      timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit',
      hour:'2-digit',minute:'2-digit',hour12:false
    }).format(new Date(time));
  }

  function lotteryScheduleDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return '';
    const day = new Date(value + 'T00:00:00Z');
    return Number.isFinite(+day) && day.toISOString().slice(0,10) === value ? value : '';
  }

  function lotteryScheduleTime(value) {
    return /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?$/.test(value || '')
      ? value.slice(0,5) : '';
  }

  function lotteryScheduleText(date, time) {
    return date ? date.replaceAll('-', '/') + (time ? ' ' + time : '') : '';
  }

  function lotteryPurchasePeriodText(schedule) {
    const start = lotteryScheduleText(schedule.pickup_start, schedule.pickup_start_time);
    const end = lotteryScheduleText(schedule.pickup_end, schedule.pickup_end_time);
    return start === end ? start : start + '～' + end;
  }

  const LOTTERY_SHARED_SCHEDULE_FIELDS = ['result_announcement_date','result_announcement_time',
    'purchase_start_date','purchase_start_time','purchase_end_date','purchase_end_time'];

  function lotterySharedScheduleValue(item, field) {
    if (field.endsWith('_time')) return lotteryScheduleTime(item[field]);
    return lotteryScheduleDate(item[field]) ||
      (field==='result_announcement_date' ? lotteryScheduleDate(item.lottery_result_end_date) : '');
  }

  function lotteryOfficialSchedule(item) {
    const resultDate = lotteryScheduleDate(item.result_announcement_date);
    const start = lotteryScheduleDate(item.purchase_start_date);
    const end = lotteryScheduleDate(item.purchase_end_date);
    return {
      result_announcement_date:resultDate || lotteryScheduleDate(item.lottery_result_end_date),
      result_announcement_time:resultDate ? lotteryScheduleTime(item.result_announcement_time) : '',
      pickup_start:start, pickup_start_time:start ? lotteryScheduleTime(item.purchase_start_time) : '',
      pickup_end:end, pickup_end_time:end ? lotteryScheduleTime(item.purchase_end_time) : ''
    };
  }

  function lotterySharedSchedulePayload(form) {
    const schedule = {};
    for (const field of LOTTERY_SHARED_SCHEDULE_FIELDS) {
      const raw = String(form.elements.namedItem(field)?.value || '').trim();
      const value = field.endsWith('_time') ? lotteryScheduleTime(raw) : lotteryScheduleDate(raw);
      if (raw && !value) throw Error('発表日・購入期間の日付と時刻を確認してください。');
      schedule[field] = value || null;
    }
    if ((schedule.result_announcement_time && !schedule.result_announcement_date) ||
        (schedule.purchase_start_time && !schedule.purchase_start_date) ||
        (schedule.purchase_end_time && !schedule.purchase_end_date))
      throw Error('時刻を入力する場合は、対応する日付も入力してください。');
    if (lotteryPickupPeriodReversed(lotteryOfficialSchedule(schedule)))
      throw Error('購入開始日時は終了日時以前にしてください。');
    return schedule;
  }

  function lotteryGenre(item) {
    const explicit = String(item.review_category || '').toLowerCase();
    if (item.manual_card_genre) return explicit || 'unknown';
    if (explicit === 'pokemon' || (item.pokemon_map_match && explicit !== 'onepiece' && explicit !== 'yugioh')) return 'pokemon';
    return explicit || 'unknown';
  }

  function lotteryListGenre(item) {
    const genre = lotteryGenre(item);
    if (/^union[ _-]?arena$/i.test(genre)) return 'unionarena';
    if (genre !== 'unknown' || item.manual_card_genre) return genre;
    const title = [item.product_name, item.official_event_title || item.event_title].join(' ').normalize('NFKC');
    return /ユニオン[・\s]*アリーナ|ユニアリ|\bUNION[\s-]*ARENA\b/i.test(title) ? 'unionarena' : genre;
  }

  function lotteryProductType(item) {
    const kind = String(item.pokemon_map_type || '').toLowerCase();
    if(['pack','deck','pack/deck'].includes(kind))return kind;
    const master=cloudProductById.get(item?.catalog_product_id);
    return master&&['pack','deck'].includes(master.category)?master.category:'unknown';
  }

  function lotteryMatchedWishlist(item) {
    const observed=String(item.product_name||'').trim();
    const master=item.catalog_product_id
      ? cloudProductById.get(item.catalog_product_id)
      : catalogProductMatch(observed,lotteryGenre(item));
    const title=productNorm(item.event_title_provisional?'':item.event_title||'');
    return wishlist.some(p=>{
      const knownType=lotteryProductType(item);
      if(knownType!=='unknown'&&!knownType.split('/').includes(p.category))return false;
      const selected=catalogProductMatch(p.name,'pokemon');
      if(master&&selected)return master.id===selected.id;
      const wanted=catalogProductKey(catalogProductCanonicalName(p.name,'pokemon'));
      if(!wanted||wanted.length<5)return false;
      if(observed)return wanted===catalogProductKey(catalogProductCanonicalName(observed,lotteryGenre(item)));
      // Historical entries with no product_name may still be found by a
      // title match, but the old pokemon_map_match guess is not authoritative.
      return !!title&&title.includes(productNorm(p.name));
    });
  }

  function updateLotteryWishlistControl() {
    const checkbox = $('lpWishlistOnly');
    const label = $('lpWishlistLabel');
    if (!checkbox || !label) return;
    label.textContent = `⭐ 「探している商品」のみ（${wishlist.length}種類）`;
    checkbox.disabled = wishlist.length === 0;
    if (!wishlist.length) checkbox.checked = false;
  }

  function fillLotteryProductSuggestions() {
    const root=$('lpProductSuggestions');
    if(!root)return;
    root.replaceChildren();
    const seen=new Set();
    const names=[
      ...cloudProducts.map(p=>p.name),
      ...cloudProductAliases.map(a=>a.alias_name)
    ];
    for(const name of names){
      if(!name||seen.has(name))continue;
      seen.add(name);
      const option=document.createElement('option');
      option.value=name;
      root.append(option);
      if(seen.size>=1200)break;
    }
  }

  function renderLotteryPrefectures() {
    const selected = $('lpPrefecture').value;
    const root = $('lpPrefecture');
    root.replaceChildren();
    const all = document.createElement('option');
    all.value = 'all'; all.textContent = '全国';root.append(all);
    for (const name of LP_PREFECTURES.filter(globalThis.TorecaLotteryRegions.includesArea)) {
      const option = document.createElement('option');
      option.value = name; option.textContent = name; root.append(option);
    }
    root.value = [...root.options].some(x => x.value === selected) ? selected : 'all';
  }


  // v21.45: Supabase overrides are a separate authoritative display layer.
  // The GitHub-collected base JSON and a user's private lottery history remain
  // untouched. A backend RLS policy limits writes to the developer UID.
  function lpLegacyApply(base) {
      if(!isLivePocketEventUrl(base.url)){
        // Never display an excluded URL simply because the Discord collector
        // discovers it again. Until the moderation table is loaded, hold all
        // external cards rather than risk revealing excluded entries.
        if(!lpExtReady)return null;
        const row=lpExtOverrides.get(base.url);
        if(row?.state==='excluded')return null;
        if(!row)return base;
        const item={...base};
        if(row.event_title){
          item.event_title=row.event_title;
          item.official_event_title=row.event_title;
          item.event_title_provisional=false;
        }
        const stores=lpExtNormalizeStores(row.stores);
        if(stores.length){
          item.stores=stores;
          item.store_name=stores[0].name;
          item.prefecture=stores[0].prefecture||'';
        }else{
          item.store_name=row.store_name||'';
          item.prefecture=row.prefecture||'';
          delete item.stores;
        }
        item.review_category=row.review_category||'unknown';
        item.pokemon_map_type=row.product_type||'unknown';
        item.application_start_at=row.application_start_at||null;
        item.application_end_at=row.application_end_at||null;
        if(base.famima_verified_at){
          // Keep manual corrections, while filling missing values from the
          // verified page and correcting the known chain-name misspelling.
          const canonical=name=>name==='ファマリーマート'?base.store_name:name;
          item.store_name=canonical(item.store_name)||base.store_name;
          item.prefecture=item.prefecture||base.prefecture;
          if(Array.isArray(item.stores))item.stores=item.stores.map(store=>({
            ...store,name:canonical(store.name),prefecture:store.prefecture||base.prefecture
          }));
          item.application_start_at=item.application_start_at||base.application_start_at;
          item.application_end_at=item.application_end_at||base.application_end_at;
        }
        item.manual_external_edit=true;
        return item;
      }
      const override=lpCloudOverrides.get(base.url);
      const location=lpLocationOverrides.get(base.url);
      if(!override&&!location)return base;
      const item={...base};
      if(override?.resolution==='title' && lpManualValidTitle(override.event_title)){
        // A validated title also supersedes a historical unavailable CSV flag.
        item.manual_page_unavailable=false;
        delete item.manual_page_unavailable_reason;
        item.event_title=override.event_title;
        item.official_event_title=override.event_title;
        item.event_title_provisional=false;
        // A title verified from this exact URL also supersedes older CSV
        // page-unavailable reports. Otherwise a corrected event could remain
        // incorrectly marked as deleted for other users.
        item.manual_page_unavailable=false;
        delete item.manual_page_unavailable_reason;
        // The genre helper is deliberately narrow: don't guess based on snippets.
        if(/ワンピース|ONE\s*PIECE/i.test(override.event_title))item.review_category='onepiece';
        else if(/遊戯王|YU-GI-OH/i.test(override.event_title))item.review_category='yugioh';
        else if(/ポケモン|ポケカ|POKEMON/i.test(override.event_title))item.review_category='pokemon';
      }
      if(override?.resolution==='unavailable') {
        item.manual_page_unavailable=true;
        item.manual_page_unavailable_reason=override.reason;
      }else if(override?.resolution==='active'){
        item.manual_page_unavailable=false;
        delete item.manual_page_unavailable_reason;
      }
      // Preserve multi-store events: never collapse several branches to one.
      if(location && (!Array.isArray(base.stores)||base.stores.length<=1)){
        const name=typeof location.store_name==='string'?location.store_name.trim():'';
        const area=LP_MANUAL_AREAS.includes(location.prefecture)?location.prefecture:'';
        if(name)item.store_name=name;
        if(area)item.prefecture=area;
        if(Array.isArray(base.stores)&&base.stores.length===1){
          const entry={...base.stores[0]};
          if(name)entry.name=name;
          if(area)entry.prefecture=area;
          item.stores=[entry];
        }
      }
      return item;
  }


  // v21.68: Per-card admin corrections are a separate layer ABOVE existing manual fixes.
  // An edited_fields entry means an intentional override, including clearing a date.
  const LP_CARD_TABLE = 'lottery_card_overrides';
  const LP_CARD_FIELDS = ['event_title','product_name','store_name','prefecture','stores',
    'application_start_at','application_end_at','review_category','product_type',...LOTTERY_SHARED_SCHEDULE_FIELDS];
  const LP_CARD_FORM_FIELDS = LP_CARD_FIELDS.filter(x=>!['store_name','prefecture','stores'].includes(x));
  const LP_CARD_SELECT = 'event_url,edited_fields,event_title,product_name,store_name,prefecture,stores,stores_override,application_start_at,application_end_at,review_category,product_type,review_complete,review_evidence,review_completed_at,review_deadline_unpublished,review_note,is_hidden,updated_at,'+
    LOTTERY_SHARED_SCHEDULE_FIELDS.join(',');
  const LP_CARD_MAX_STORES = 100;
  let lpCardOverrides = new Map(), lpCardReady = false, lpCardLoading = null;
  let lpCardLastFetch = 0, lpCardError = '', lpCardEditing = '', lpCardBusy = false;

  function lpCardOverlay(base) {
    if (!base) return null;
    const row = lpCardOverrides.get(base.url);
    // The flag applies even when the card has no field corrections.
    if (!row || ((!Array.isArray(row.edited_fields)||!row.edited_fields.length) &&
      row.is_hidden!==true)) return base;
    const item = {...base}, fields = new Set(row.edited_fields||[]);
    if(row.is_hidden===true)item.manual_card_hidden=true;
    if (fields.has('event_title')) {
      item.event_title = row.event_title || '';
      item.official_event_title = item.event_title;
      item.event_title_provisional = false;
      item.manual_card_title = true;
    }
    if (fields.has('product_name')) {
      item.product_name = row.product_name || '';
      item.manual_card_product = true;
    }
    if (fields.has('review_category')) {
      item.review_category = row.review_category || 'unknown';
      item.manual_card_genre = true;
    }
    if (fields.has('product_type')) item.pokemon_map_type = row.product_type || 'unknown';
    if (fields.has('application_start_at')) item.application_start_at = row.application_start_at || null;
    if (fields.has('application_end_at')) item.application_end_at = row.application_end_at || null;
    for (const field of LOTTERY_SHARED_SCHEDULE_FIELDS) {
      if (fields.has(field)) item[field] = row[field];
    }
    if (fields.has('result_announcement_date') || fields.has('result_announcement_time')) delete item.store_notice_result_note;
    if (['purchase_start_date','purchase_start_time','purchase_end_date','purchase_end_time'].some(key=>fields.has(key))) {
      delete item.store_notice_purchase_note;
      delete item.pickup_period_note;
    }
    // Clearing the edited date also hides the older collector's fallback date.
    if (fields.has('result_announcement_date')) delete item.lottery_result_end_date;
    const storeEdited = fields.has('store_name'), areaEdited = fields.has('prefecture');
    // v21.80: Prefer the new 100-store JSONB column. Older rows that used
    // "stores" remain readable, as do v21.68 single-store corrections.
    // "stores" stays the edited_fields marker for database compatibility.
    const correctedStores=Array.isArray(row.stores_override)
      ? row.stores_override : row.stores;
    if (fields.has('stores') && Array.isArray(correctedStores)) {
      // Store-specific corrections supersede old single-store fields. The
      // collected base and the legacy/manual location layers stay untouched.
      item.stores=correctedStores.map(x=>({
        name:String(x?.name||''),prefecture:String(x?.prefecture||'')
      })).filter(x=>x.name.trim());
      item.store_name=item.stores[0]?.name||'';
      item.prefecture=item.stores[0]?.prefecture||'';
    } else if ((storeEdited || areaEdited) && (!Array.isArray(base.stores) || base.stores.length <= 1)) {
      // Keep already-saved single-store overrides from earlier versions.
      if (storeEdited) item.store_name = row.store_name || '';
      if (areaEdited) item.prefecture = row.prefecture || '';
      const existing = Array.isArray(base.stores) ? base.stores[0] : null;
      const name = storeEdited ? item.store_name : (existing?.name || item.store_name || '');
      const area = areaEdited ? item.prefecture : (existing?.prefecture || item.prefecture || '');
      if (name) item.stores = [{...(existing || {}),name,prefecture:area}];
      else delete item.stores;
    }
    item.manual_card_edit = true;
    return item;
  }

  async function lpCardRefresh(force = false) {
    if (!supabaseClient) { lpCardError = 'Supabaseに接続できていません'; return false; }
    if (!force && lpCardReady && Date.now()-lpCardLastFetch < 30000) return true;
    if (lpCardLoading) return lpCardLoading;
    lpCardLoading = (async () => {
      try {
        const {data,error} = await supabaseClient.from(LP_CARD_TABLE)
          .select(LP_CARD_SELECT)
          .limit(5000);
        if (error) throw error;
        lpCardOverrides = new Map((data || []).filter(x=>safeLotteryUrl(x.event_url))
          .map(x=>[x.event_url,x]));
        lpCardReady = true; lpCardError = ''; lpCardLastFetch = Date.now();
        lpCloudApply();
        if(isDeveloper()&&lpDevReviewLoaded)lpDevReviewRender();
        return true;
      } catch(error) {
        lpCardError = String(error?.message || error);
        console.warn('抽選カード編集情報の取得に失敗:',error);
        return false;
      } finally { lpCardLoading = null; }
    })();
    return lpCardLoading;
  }

  function lpCardEditableValue(item, field) {
    if (!item) return '';
    if (field === 'event_title') return item.event_title_provisional ? '' : String(item.event_title || '');
    if (field === 'store_name') return String(lotteryStoreEntries(item)[0]?.name || item.store_name || '');
    if (field === 'prefecture') return String(lotteryStoreEntries(item)[0]?.prefecture || item.prefecture || '');
    if (field === 'review_category') return lotteryGenre(item);
    if (field === 'product_type') return lotteryProductType(item);
    if (field === 'application_start_at' || field === 'application_end_at') return lpExtDateInput(item[field]);
    if (LOTTERY_SHARED_SCHEDULE_FIELDS.includes(field)) return lotterySharedScheduleValue(item,field);
    return String(item[field] || '');
  }

  function lpCardSetStatus(message) {
    const target = $('lpCardStatus');
    if (target) target.textContent = message;
  }


  // v21.80: The admin card dialog supports an ordered, per-store list for
  // LivePocket and external-site lotteries without mutating source JSON.
  // Explicit store directory supplied by the administrator (22 locations).
  // This preset is never applied without pressing the bulk-add button.
  const LP_YELLOW_SUBMARINE_STORES = [
    ['イエローサブマリン札幌GAMESHOP','北海道'],
    ['イエローサブマリン横浜店','神奈川県'],
    ['イエローサブマリン新宿店','東京都'],
    ['イエローサブマリン池袋GAMESHOP','東京都'],
    ['イエローサブマリン町田GAMESHOP','東京都'],
    ['イエローサブマリン横浜西口店','神奈川県'],
    ['イエローサブマリン川越カードショップ','埼玉県'],
    ['イエローサブマリン大宮本店・プレイソフト','埼玉県'],
    ['イエローサブマリン千葉ゲームショップ','千葉県'],
    ['イエローサブマリン宇都宮店','栃木県'],
    ['イエローサブマリン溝口店','神奈川県'],
    ['イエローサブマリン川崎店','神奈川県'],
    ['イエローサブマリン立川店','東京都'],
    ['イエローサブマリン柏店','千葉県'],
    ['イエローサブマリン秋葉原本店★ミント','東京都'],
    ['イエローサブマリン京都店','京都府'],
    ['イエローサブマリン名古屋GAMESHOP','愛知県'],
    ['イエローサブマリンなんば本店','大阪府'],
    ['イエローサブマリン三宮店','兵庫県'],
    ['イエローサブマリン姫路店','兵庫県'],
    ['イエローサブマリンマジッカーズ福岡店','福岡県'],
    ['イエローサブマリン広島店','広島県']
  ].map(([name,prefecture])=>({name,prefecture}));


  // Yellow Submarine, Tochigi GEO and Tochigi TSUTAYA directories are shared by
  // card editing and manual lottery registration. Applying one is opt-in.
  const LP_GEO_TOCHIGI_STORES = [
    ['GEO足利鹿島店','栃木県'],
    ['GEO足利店','栃木県'],
    ['GEO宇都宮今泉店','栃木県'],
    ['GEO宇都宮鶴田店','栃木県'],
    ['GEO大平店','栃木県'],
    ['GEO鹿沼店','栃木県'],
    ['GEO佐野高萩店','栃木県'],
    ['GEO城東店','栃木県'],
    ['GEO並木店','栃木県'],
    ['GEO西那須野店','栃木県'],
    ['GEO羽川店','栃木県'],
    ['GEO東峰店','栃木県'],
    ['GEO間々田店','栃木県']
  ].map(([name,prefecture])=>({name,prefecture}));

  // This 13-store directory is based on the lottery card's listed branches.
  // It is a selectable candidate preset, not a claim that all branches are
  // participating in every lottery.
  const LP_TSUTAYA_TOCHIGI_STORES = [
    ['ビッグワンTSUTAYAさくら店','栃木県'],
    ['TSUTAYA 宇都宮テクノ店','栃木県'],
    ['TSUTAYA 鹿沼店','栃木県'],
    ['TSUTAYA 自治医大店','栃木県'],
    ['TSUTAYA 作新学院前店','栃木県'],
    ['TSUTAYA 真岡店','栃木県'],
    ['TSUTAYA 400号西那須野店','栃木県'],
    ['TSUTAYA 竹林店','栃木県'],
    ['TSUTAYA Trading Card 宇都宮インターパークビレッジ','栃木県'],
    ['TSUTAYA 栃木城内店','栃木県'],
    ['TSUTAYA 東簗瀬店','栃木県'],
    ['TSUTAYA 宇都宮南店','栃木県'],
    ['TSUTAYA 佐野店','栃木県']
  ].map(([name,prefecture])=>({name,prefecture}));

  // The 46 participating branches listed in CustomForm lottery 258807.
  // This shared preset is available in registration and card editing.
  const LP_WONDERGOO_GROUP_STORES = [
    ["Ganryu秋葉原店","東京都"],
    ["Ganryu名古屋大須店","愛知県"],
    ["WonderGOOひたちなか店","茨城県"],
    ["WonderGOO真岡店","栃木県"],
    ["WonderGOO茂原店","千葉県"],
    ["WonderGOO足利店","栃木県"],
    ["WonderGOO鹿島店","茨城県"],
    ["WonderGOO鹿沼店","栃木県"],
    ["WonderGOO石岡店","茨城県"],
    ["WonderGOO那珂店","茨城県"],
    ["WonderGOO水戸笠原店","茨城県"],
    ["WonderGOOひたち野うしく店","茨城県"],
    ["WonderGOO古河店","茨城県"],
    ["WonderGOO小山店","栃木県"],
    ["WonderGOO鎌ヶ谷店","千葉県"],
    ["WonderGOO守谷店","茨城県"],
    ["WonderGOO鉾田店","茨城県"],
    ["WonderGOO日立中央店","茨城県"],
    ["WonderGOO常陸大宮店","茨城県"],
    ["WonderGOO下館店","茨城県"],
    ["WonderGOO旭店","千葉県"],
    ["WonderGOO大田原店","栃木県"],
    ["WonderGOO千葉ニュータウン店","千葉県"],
    ["WonderGOO八街店","千葉県"],
    ["WonderGOO北茨城店","茨城県"],
    ["WonderGOOいわき鹿島店","福島県"],
    ["WonderGOOつくば店","茨城県"],
    ["WonderGOO富里店","千葉県"],
    ["WonderGOO成東店","千葉県"],
    ["WonderGOO日立田尻店","茨城県"],
    ["WonderGOO本庄店","埼玉県"],
    ["WonderGOO下野店","栃木県"],
    ["新星堂熊谷店","埼玉県"],
    ["新星堂ニッケコルトンプラザ店","千葉県"],
    ["新星堂アピタ松任店","石川県"],
    ["新星堂小田原ダイナシティ店","神奈川県"],
    ["新星堂アリオ葛西店","東京都"],
    ["新星堂アピタ岡崎北店","愛知県"],
    ["新星堂鶴岡店","山形県"],
    ["新星堂船橋ヨーカドー店","千葉県"],
    ["新星堂アスナル金山店","愛知県"],
    ["新星堂mozoワンダーシティ店","愛知県"],
    ["新星堂アリオ深谷店","埼玉県"],
    ["新星堂福山店","広島県"],
    ["新星堂立場ヨーカドー店","神奈川県"],
    ["新星堂イオンモール佐野新都市店","栃木県"]
  ].map(([name,prefecture])=>({name,prefecture}));

  const LP_BUILTIN_STORE_PRESETS = {
    'yellow-submarine':{label:'イエローサブマリン',rows:LP_YELLOW_SUBMARINE_STORES},
    'geo-tochigi':{label:'GEO 栃木',rows:LP_GEO_TOCHIGI_STORES},
    'tsutaya-tochigi':{label:'TSUTAYA 栃木',rows:LP_TSUTAYA_TOCHIGI_STORES},
    'wondergoo-shinseido-ganryu':{label:'WonderGOO・新星堂・Ganryu',rows:LP_WONDERGOO_GROUP_STORES}
  };
  function lpBuiltinStorePresetOptions(){
    return Object.entries(LP_BUILTIN_STORE_PRESETS).map(([id,preset])=>
      '<option value="'+escape(id)+'">'+escape(preset.label)+'（'+
      lotteryCanonicalStores(preset.rows).length+'店舗）</option>').join('');
  }
  function lpIsBareGeoTochigiChain(name,prefecture=''){
    const plain=String(name||'').normalize('NFKC')
      .replace(/[\s　・･._－（）()【】「」-]+/g,'').toLowerCase();
    const area=String(prefecture||'').trim();
    return (['geo栃木','ゲオ栃木','geo栃木県','ゲオ栃木県'].includes(plain)&&
        (!area||area==='栃木県')) ||
      (['geo','ゲオ'].includes(plain)&&area==='栃木県');
  }
  function lpIsBareTsutayaTochigiChain(name,prefecture=''){
    const plain=String(name||'').normalize('NFKC')
      .replace(/[\s　・･._－（）()【】「」-]+/g,'').toLowerCase();
    const area=String(prefecture||'').trim();
    return (['tsutaya栃木','tsutaya栃木県','ツタヤ栃木','ツタヤ栃木県'].includes(plain)&&
        (!area||area==='栃木県')) ||
      (['tsutaya','ツタヤ'].includes(plain)&&area==='栃木県');
  }
  function lpPresetStoreKey(store){
    const resolved=lotteryCanonicalStore(store);
    return String(resolved.name||'').normalize('NFKC').toLocaleLowerCase('ja-JP')
      .replace(/[\s　・･._－（）()【】「」-]+/g,'')+
      '|'+String(resolved.prefecture||'');
  }

  function lpIsBareYellowChain(name){
    const plain=String(name||'').trim()
      .replace(/[\s　・･._－（）()【】「」-]+/g,'').toLowerCase();
    return ['イエローサブマリン','イエローサブマリン店',
      'イエサブ','イエサブ店'].includes(plain);
  }

  function lpCardStoreRender(stores) {
    const root=$('lpCardStoreRows'),summary=$('lpCardStoresSummary');
    if(!root||!summary)return;
    const entries=Array.isArray(stores)?stores:[];
    // When there are zero stores, do not create a fake input row: tapping
    // "Add store" must explicitly add a new row (no automatic keyboard).
    const shown=entries;
    root.innerHTML=shown.length?shown.map((store,index)=>{
      const canonical=lotteryCanonicalStore(store);
      const name=String(canonical?.name||''),area=String(canonical?.prefecture||'');
      // Some imported sources have a custom area label. Preserve it as an
      // explicit option rather than quietly changing it when saving a title.
      const customArea=area&&!LP_MANUAL_AREAS.includes(area)
        ? '<option value="'+escape(area)+'" selected>既存地域：'+escape(area)+'</option>' : '';
      const options=customArea+'<option value=""'+(!area?' selected':'')+'>都道府県未確認</option>'+
        LP_MANUAL_AREAS.map(x=>'<option value="'+escape(x)+'"'+(x===area?' selected':'')+'>'+escape(x)+'</option>').join('');
      return '<div class="lp-card-store-row" data-lp-store-index="'+index+'">'+
        '<div class="lp-card-store-header"><strong>店舗 '+(index+1)+'</strong>'+
        '<button type="button" data-lp-store-remove="'+index+'" aria-label="店舗 '+(index+1)+' を削除">削除</button></div>'+
        '<label>店舗名<input type="text" data-lp-store-name maxlength="200" autocomplete="off" value="'+escape(name)+'" placeholder="店舗名を入力"></label>'+
        '<label>地域・都道府県<select data-lp-store-prefecture>'+options+'</select></label>'+
      '</div>';
    }).join('') :
      '<p class="lp-card-store-empty">対象店舗は0件です。「＋ 店舗を追加」から新しい店舗を登録できます。</p>';
    summary.textContent='🏬 対象店舗 '+entries.length+'件（店舗別に編集・追加・削除）';
  }

  function lpCardStoreRead(strict=true) {
    const nodes=[...$('lpCardStoreRows').querySelectorAll('.lp-card-store-row')];
    if(nodes.length>LP_CARD_MAX_STORES)throw Error('店舗登録は最大'+LP_CARD_MAX_STORES+'件です。');
    const rows=nodes.map(node=>{
      const store={
        name:String(node.querySelector('[data-lp-store-name]')?.value||'').trim(),
        prefecture:String(node.querySelector('[data-lp-store-prefecture]')?.value||'').trim()
      };
      const canonical=globalThis.window?.TorecaStoreAliases?.resolve?.(store)||store;
      return {name:canonical.name,prefecture:canonical.prefecture};
    });
    if(strict){
      const keys=new Set();
      // Keep nonstandard area values already present in legacy or card
      // overrides; newly selected values must be recognized prefectures.
      const base=lotteryBaseItems.find(x=>x.url===lpCardEditing);
      const current=base ? lpCardOverlay(lpLegacyApply(base)) : null;
      const previousAreas=new Set(lotteryStoreEntries(current||{}).map(x=>x.prefecture).filter(Boolean));
      for(const row of rows){
        if(!row.name){
          // An added row is intentional, not an implicit placeholder.
          // Do not silently discard it when the admin presses Save.
          throw Error('店舗名が空欄です。入力するか、不要な行は「削除」を押してください。');
        }
        if(row.name.length>200)throw Error('店舗名は200文字以内で入力してください。');
        if(row.prefecture&&!LP_MANUAL_AREAS.includes(row.prefecture)&&!previousAreas.has(row.prefecture))
          throw Error('正しい都道府県を選択してください。');
        const key=(row.name+'|'+row.prefecture).normalize('NFKC').toLowerCase();
        if(keys.has(key))throw Error('同じ店舗名・都道府県が重複しています：'+row.name);
        keys.add(key);
      }
    }
    return strict?rows.filter(row=>row.name):rows;
  }

  function lpCardOpen(url) {
    if (!isDeveloper() || !safeLotteryUrl(url)) return;
    const base = lotteryBaseItems.find(x=>x.url === url);
    const dialog = $('lpCardDialog'), form = $('lpCardForm');
    if (!base || !dialog || !form) return;
    if (!lpCardReady) {
      alert('カード編集用データの取得を確認できません。再読み込みしてください。 '+lpCardError);
      return;
    }
    const item = resolveLotteryProductMaster(lpCardOverlay(lpLegacyApply(base)));
    if (!item) return;
    lpCardEditing = url;
    lpCardReviewUrl='';
    $('lpCardReviewConfirm').hidden=true;
    form.reset();
    for (const field of LP_CARD_FORM_FIELDS) {
      const el = form.elements.namedItem(field);
      if (el) el.value = lpCardEditableValue(item,field);
    }
    normalizeCatalogProductInput(form);
    fillCatalogProductInputs();
    const currentStores=lotteryStoreEntries(item);
    lpCardStoreRender(currentStores);
    // The chain list is a suggestion, never proof that this draw includes
    // every branch. Requiring a confirmation preserves verified store scope.
    if($('lpCardStorePreset')){
      const single=currentStores.length===1?currentStores[0]:null;
      $('lpCardStorePreset').value=single&&lpIsBareYellowChain(single.name)
        ? 'yellow-submarine'
        : single&&lpIsBareGeoTochigiChain(single.name,single.prefecture)
        ? 'geo-tochigi'
        : single&&lpIsBareTsutayaTochigiChain(single.name,single.prefecture)
        ? 'tsutaya-tochigi' : '';
    }
    // Automatically expose multi-store controls; single-store stays folded.
    $('lpCardStoresFold').open=currentStores.length>1;
    const link = $('lpCardSourceLink');
    link.href = url;
    link.textContent = '🔗 元の抽選ページ ↗';
    $('lpCardReset').hidden = !lpCardOverrides.has(url) ||
      lpCardOverrides.get(url)?.is_hidden===true;
    lpCardVisibilityControls(url);
    lpCardSelectTab('edit');
    const modalFeedback=$('lpCardHiddenModalFeedback');
    if(modalFeedback)modalFeedback.textContent='';
    $('lpCardHistoryFold').open = false;
    $('lpCardHistory').textContent = '履歴を開くと直近の編集履歴を読み込みます。';
    lpCardSetStatus('変更した項目のみ上書きします。元の手動修正は保持されます。');
    const queueRow=lpDevReviewRows.find(row=>row.url===url);
    const unresolved=window.TorecaUnifiedReview?.fieldsFor?.(
      base,item,queueRow,lpDevUnifiedSnapshot())||[];
    if(isLivePocketEventUrl(url)&&
       (unresolved.length||!lpCardOverrides.get(url)?.review_complete)){
      lpCardReviewUrl=url;
      $('lpCardReviewConfirm').hidden=false;
      const labels={title:'抽選名',store:'対象店舗',area:'地域',start:'応募開始',deadline:'応募締切'};
      $('lpCardReviewMissing').textContent=unresolved.length?
        '未確認項目：'+unresolved.map(key=>labels[key]||key).join('・')+
        '。修正項目は保存後に未確認一覧へ反映します。公式確認も記録する場合は下の欄を使ってください。':
        '未確認項目はありません。公式ページとの照合を記録する場合のみ確認欄を利用してください。';
    }
    dialog.showModal();
    // Prevent an iPhone keyboard popup by focusing a non-editable heading.
    $('lpCardDialogTitle')?.focus({preventScroll:true});
  }

  async function lpCardHistoryLoad() {
    if (!isDeveloper() || !lpCardEditing || !$('lpCardHistoryFold').open) return;
    const url = lpCardEditing, panel = $('lpCardHistory');
    panel.textContent = '編集履歴を取得しています…';
    const {data,error} = await supabaseClient.from('lottery_card_edit_history')
      .select('action,edited_at,previous_value,new_value')
      .eq('event_url',url).order('edited_at',{ascending:false}).limit(12);
    if (lpCardEditing !== url) return;
    if (error) { panel.textContent = '履歴を取得できません：'+error.message; return; }
    if (!data?.length) { panel.textContent = 'カード編集の履歴はまだありません。'; return; }
    const labels = {event_title:'イベント名',product_name:'商品名',store_name:'店舗',
      prefecture:'地域',stores:'対象店舗一覧',review_category:'ジャンル',product_type:'商品区分',
      application_start_at:'応募開始',application_end_at:'応募締切',
      result_announcement_date:'抽選発表日',result_announcement_time:'発表時刻',
      purchase_start_date:'購入開始日',purchase_start_time:'購入開始時刻',
      purchase_end_date:'購入終了日',purchase_end_time:'購入終了時刻'};
    panel.innerHTML = '<ol>'+data.map(row => {
      const before = row.previous_value || {}, after = row.new_value || {};
      // The audit trigger records both JSONB columns. Compare the effective
      // list so repeated edits are visible even when the marker stays "stores".
      const changes = LP_CARD_FIELDS.filter(k=>{
        const previous=k==='stores' ? (before.stores_override ?? before.stores) : before[k];
        const current=k==='stores' ? (after.stores_override ?? after.stores) : after[k];
        return JSON.stringify(previous)!==JSON.stringify(current)
          || (!!before.edited_fields?.includes(k) !== !!after.edited_fields?.includes(k));
      });
      const when = lotteryJapaneseDate(row.edited_at) || String(row.edited_at || '');
      const visibility=before.is_hidden!==after.is_hidden?
        (after.is_hidden?'一覧から非表示':'一覧に復元'):'';
      return '<li><strong>'+escape(when)+'</strong> ／ '+
        escape(visibility||(row.action==='DELETE'?'カード修正を解除':
          row.action==='INSERT'?'新規修正':'修正更新'))+
        '<div>'+escape(changes.map(x=>labels[x]).join('・')||
          (visibility?'公開状態の変更':'修正内容の整理'))+'</div></li>';
    }).join('')+'</ol>';
  }

  // Ordinary Save must not erase a previously verified official record.
  function lpCardShouldDelete(reset,editedCount,inReview,saved){
    return !!reset||(editedCount===0&&!inReview&&!saved?.review_complete&&
      !saved?.is_hidden);
  }
  // All stores and prefectures must be genuine, not unresolved placeholders.
  function lpCardVerifiedStores(stores){
    const goodName=window.TorecaUnifiedReview?.validStore||
      (name=>!!String(name||'').trim()&&!/^(未確認|不明|店舗未確認)$/.test(String(name||'').trim()));
    const goodArea=window.TorecaUnifiedReview?.validArea||
      (area=>LP_MANUAL_AREAS.includes(area));
    return Array.isArray(stores)&&stores.length>0&&
      stores.every(row=>goodName(row?.name)&&goodArea(row?.prefecture));
  }

  // v21.132: dedicated edit/visibility tabs. Switching tabs never resets
  // the form, so an unfinished correction remains intact when returning.
  function lpCardSelectTab(tab){
    if(!isDeveloper()||!['edit','hidden'].includes(tab))return false;
    const editing=tab==='edit';
    const editPane=$('lpCardForm'),hiddenPane=$('lpCardHiddenPane');
    const editButton=$('lpCardEditTab'),hiddenButton=$('lpCardHiddenTab');
    if(!editPane||!hiddenPane||!editButton||!hiddenButton)return false;
    editPane.hidden=!editing;
    hiddenPane.hidden=editing;
    for(const [button,selected] of [[editButton,editing],[hiddenButton,!editing]]){
      button.setAttribute('aria-selected',selected?'true':'false');
      button.tabIndex=selected?0:-1;
    }
    if(!editing)lpCardHiddenRender();
    const dialog=$('lpCardDialog');
    if(dialog)dialog.scrollTop=0;
    return true;
  }

  // Card visibility is independent of source moderation and field corrections.
  function lpCardVisibilityControls(url){
    const hidden=lpCardOverrides.get(url)?.is_hidden===true;
    const hide=$('lpCardHide'),restore=$('lpCardRestore');
    if(hide)hide.hidden=hidden;
    if(restore)restore.hidden=!hidden;
    const status=$('lpCardVisibilityState');
    if(status)status.textContent=hidden?
      '🚫 この抽選は全ユーザーの抽選一覧で非表示です。復元できます。':
      '抽選一覧からのみ非表示にできます。応募記録と編集履歴は残ります。';
  }

  function lpCardHiddenRender(){
    if(!isDeveloper())return;
    const devList=$('lpCardHiddenList'),devCount=$('lpCardHiddenCount');
    const modalList=$('lpCardHiddenModalList'),modalCount=$('lpCardHiddenModalCount');
    const tabCount=$('lpCardHiddenTabCount');
    if(!lpCardReady){
      for(const count of [devCount,modalCount,tabCount])
        if(count)count.textContent='確認中';
      for(const host of [devList,modalList])
        if(host)host.innerHTML='<p class="hint">非表示の抽選情報を取得しています。</p>';
      return;
    }
    const rows=[...lpCardOverrides.values()].filter(row=>
      row?.is_hidden===true&&safeLotteryUrl(row.event_url));
    for(const count of [devCount,modalCount,tabCount])
      if(count)count.textContent=rows.length+'件';
    function rowHtml(row,inModal){
      const base=lotteryBaseItems.find(item=>item.url===row.event_url);
      const title=(row.edited_fields?.includes('event_title')&&row.event_title)||
        base?.event_title||row.event_title||row.event_url;
      const url=escape(row.event_url);
      return '<article class="lp-card-hidden-row">'+
        '<strong>'+escape(title)+'</strong>'+
        '<a href="'+url+'" target="_blank" rel="noopener noreferrer">🔗 元の抽選ページ</a>'+
        '<div class="lp-card-hidden-actions">'+
        (!inModal&&base&&lpExtOverrides.get(row.event_url)?.state!=='excluded'?
          '<button type="button" data-lp-card-hidden-edit="'+url+'">✏️ 編集</button>':'')+
        '<button type="button" data-lp-card-hidden-restore="'+url+'">↩️ 一覧に復元</button>'+
        '</div></article>';
    }
    const empty='<p class="hint">非表示にしている抽選はありません。</p>';
    if(devList)devList.innerHTML=rows.length?
      rows.map(row=>rowHtml(row,false)).join(''):empty;
    if(modalList)modalList.innerHTML=rows.length?
      rows.map(row=>rowHtml(row,true)).join(''):empty;
  }

  async function lpCardVisibilityChange(url,hidden,fromDialog=false){
    const feedback=fromDialog?$('lpCardHiddenModalFeedback'):$('lpCardHiddenFeedback');
    if(lpCardBusy)return false;
    let problem='';
    if(!isDeveloper()||!authUser?.id)problem='開発者としてログインしてください。';
    else if(!supabaseClient||!lpCardReady)problem='表示設定を読み込めません。画面上部の「更新」を押してください。';
    else if(!safeLotteryUrl(url))problem='対象の抽選URLを確認できません。';
    if(problem){
      if(feedback)feedback.textContent='⚠ '+problem;
      return false;
    }
    const message=hidden
      ? 'この抽選を全ユーザーの抽選一覧から削除（非表示）しますか？\n'+
        '元データ・カード修正履歴・個人の応募記録は消えません。\n'+
        '未保存の編集内容は保存されません。あとで開発タブから復元できます。'
      : 'この抽選を全ユーザーの抽選一覧に復元しますか？';
    if(!confirm(message))return false;
    lpCardBusy=true;
    const controls=[$('lpCardHide'),$('lpCardRestore')].filter(Boolean);
    controls.forEach(button=>button.disabled=true);
    if(feedback)feedback.textContent='🔄 保存しています…';
    try{
      const payload={is_hidden:hidden,updated_by:authUser.id,updated_at:new Date().toISOString()};
      const table=supabaseClient.from(LP_CARD_TABLE);
      // Only the supplied columns participate in the upsert, including if
      // another editor creates a correction between opening the card and saving.
      const query=hidden?table.upsert({event_url:url,...payload},{onConflict:'event_url'}):
        table.update(payload).eq('event_url',url);
      const {data,error}=await query.select(LP_CARD_SELECT).maybeSingle();
      if(!error&&((hidden&&!data)||(data&&(data.event_url!==url||data.is_hidden!==hidden))))
        throw Error('保存結果を確認できませんでした。');
      // A realtime read that started before the write can contain the old state.
      if(lpCardLoading)await lpCardLoading;
      if(!error){
        if(data)lpCardOverrides.set(url,data);
        else lpCardOverrides.delete(url);
        lpCloudApply();
      }
      const refreshed=await lpCardRefresh(true);
      const matches=(lpCardOverrides.get(url)?.is_hidden===true)===hidden;
      if(error&&(!refreshed||!matches))throw error;
      if(!matches)throw Error('別の操作で表示設定が変更されました。');
      let result=hidden?'✅ 非表示にしました。':'✅ 一覧に復元しました。';
      if(!hidden&&lpExtOverrides.get(url)?.state==='excluded')
        result='カードの非表示を解除しました。外部抽選の除外設定が有効です。';
      if(!refreshed)result+=' 最新の一覧は画面上部の「更新」で再取得できます。';
      if(feedback)feedback.textContent=result;
      return true;
    }catch(error){
      if(feedback)feedback.textContent='⚠ 表示設定を確認してください。'+String(error?.message||error);
      return false;
    }finally{
      lpCardBusy=false;
      controls.forEach(button=>button.disabled=false);
    }
  }

  async function lpCardWrite(reset = false) {
    if (!isDeveloper() || !lpCardReady || lpCardBusy || !lpCardEditing) return;
    const url=lpCardEditing, base=lotteryBaseItems.find(x=>x.url===url);
    if (!base) { lpCardSetStatus('元の抽選情報がありません。'); return; }
    const form=$('lpCardForm');
    const legacy=lpLegacyApply(base);
    if (!legacy) { lpCardSetStatus('除外済みのイベントです。'); return; }
    const saved=lpCardOverrides.get(url);
    const payload={event_url:url,updated_by:authUser.id,updated_at:new Date().toISOString()};
    // Preserve a confirmed review when editing the same card later.
    if(saved?.review_complete){
      payload.review_complete=true;
      payload.review_evidence=saved.review_evidence;
      payload.review_completed_at=saved.review_completed_at;
      payload.review_deadline_unpublished=!!saved.review_deadline_unpublished;
      payload.review_note=saved.review_note||null;
    }
    const edited=[];
    try {
      if (reset) {
        if (!saved) return;
        if(saved.is_hidden===true)throw Error('非表示の抽選は先に一覧に復元してください。');
        if (!confirm('カードからの手動修正を解除し、従来の修正内容に戻しますか？ 編集履歴は残ります。')) return;
      } else {
        normalizeCatalogProductInput(form);
        const schedule=lotterySharedSchedulePayload(form);
        const inherited=resolveLotteryProductMaster(legacy);
        const current=resolveLotteryProductMaster(lpCardOverlay(legacy));
        const savedFields=new Set(saved?.edited_fields||[]);
        for (const field of LP_CARD_FORM_FIELDS) {
          const isScheduleField=LOTTERY_SHARED_SCHEDULE_FIELDS.includes(field);
          const raw=isScheduleField ? schedule[field] || '' : String(form.elements.namedItem(field)?.value || '').trim();
          const productField=['product_name','review_category','product_type'].includes(field);
          const original=lpCardEditableValue(productField&&!savedFields.has(field)?current:inherited,field);
          if (raw.length > 200) throw Error('入力文字数を確認してください：'+field);
          if (field==='review_category' && !['unknown','pokemon','onepiece','yugioh'].includes(raw))
            throw Error('ジャンルが不正です。');
          if (field==='product_type' && !['unknown','pack','deck','pack/deck'].includes(raw))
            throw Error('商品区分が不正です。');
          if (raw !== original || (field==='product_name'&&savedFields.has(field))) {
            edited.push(field);
            payload[field] = isScheduleField ? schedule[field] :
              (field==='application_start_at' || field==='application_end_at' ? lpExtDateSave(raw) : raw);
          } else payload[field] = null;
        }
        // Compare against the unmodified legacy view. An already-saved list
        // survives unrelated title/date edits, and never overwrites the source.
        const desiredStores=lpCardStoreRead();
        const legacyStores=lotteryStoreEntries(legacy).map(x=>({
          name:x.name.trim(),prefecture:x.prefecture.trim()
        }));
        if (JSON.stringify(desiredStores)!==JSON.stringify(legacyStores)) {
          edited.push('stores');
          payload.stores_override=desiredStores;
        } else payload.stores_override=null;
        // The new column supports 100 rows; clear the old 60-row column on
        // rewrite while retaining older rows through lpCardOverlay fallback.
        // Legacy/manual fixes remain stored in their original tables.
        payload.stores=null;
        payload.store_name=null;
        payload.prefecture=null;
        const start = lpExtDateSave(String(form.elements.namedItem('application_start_at').value || ''));
        const end = lpExtDateSave(String(form.elements.namedItem('application_end_at').value || ''));
        if (start && end && Date.parse(start)>Date.parse(end))
          throw Error('応募開始日時は締切より前にしてください。');
        payload.edited_fields=edited;
        // The DB catalog trigger needs the effective genre/type even if the
        // developer edited only the product name. Do not add those fields to
        // edited_fields: the lottery card still inherits its original values.
        if(edited.includes('product_name')){
          if(!payload.review_category)
            payload.review_category=String(form.elements.namedItem('review_category')?.value||lotteryGenre(legacy)||'unknown');
          if(!payload.product_type)
            payload.product_type=String(form.elements.namedItem('product_type')?.value||lotteryProductType(legacy)||'unknown');
        }
        if(lpCardReviewUrl===url){
          const confirmed=form.elements.namedItem('review_confirmed').checked;
          const evidence=form.elements.namedItem('review_evidence').value;
          const unpublished=form.elements.namedItem('review_deadline_unpublished').checked;
          const title=String(form.elements.namedItem('event_title').value||'').trim();
          if(confirmed){
            const needs=window.TorecaUnifiedReview?.fieldsFor?.(
              base,lpCardOverlay(legacy),lpDevReviewRows.find(x=>x.url===url),
              lpDevUnifiedSnapshot())||[];
            if(!['official_page_viewed','official_screenshot_viewed'].includes(evidence))
              throw Error('公式情報の確認完了には確認方法を選択してください。');
            if(needs.includes('title')&&!lpManualValidTitle(title))
              throw Error('公式の正式イベント名を入力してください。');
            if((needs.includes('store')||needs.includes('area'))&&
               !lpCardVerifiedStores(desiredStores))
              throw Error('対象店舗名と都道府県を正しく入力してください。');
            if(unpublished&&end)throw Error('締切日時と「公式に記載なし」は同時指定できません。');
            if(needs.includes('deadline')&&!end&&!unpublished)
              throw Error('応募締切を入力するか、公式に記載なしを確認してください。');
            payload.review_complete=true;
            payload.review_evidence=evidence;
            payload.review_completed_at=new Date().toISOString();
            payload.review_deadline_unpublished=unpublished&&!end;
            payload.review_note=unpublished?'公式ページに応募締切の記載なし':null;
          }
        }
        if(saved?.review_complete&&payload.review_complete){
          // A previously confirmed record cannot hide newly cleared fields.
          const title=String(form.elements.namedItem('event_title').value||'').trim();
          if(!lpManualValidTitle(title)||!lpCardVerifiedStores(desiredStores)||
             (!end&&!payload.review_deadline_unpublished)){
            payload.review_complete=false;payload.review_evidence=null;
            payload.review_completed_at=null;payload.review_deadline_unpublished=false;
            payload.review_note=null;
          }
        }
        if (!edited.length && !form.elements.namedItem('review_confirmed').checked &&
            !saved?.edited_fields?.length) {
          // Never reset a confirmed review on an unchanged ordinary edit.
          if(saved?.review_complete){
            lpCardSetStatus('変更された項目はありません。確認完了の記録は維持しています。');
            return;
          }
          if(!saved){
            lpCardSetStatus('変更された項目はありません。'); return;
          }
        }
      }
    } catch(error) { lpCardSetStatus('⚠ '+(error?.message || error)); return; }
    lpCardBusy=true;
    const buttons=[...form.querySelectorAll('button')];
    buttons.forEach(x=>x.disabled=true);
    lpCardSetStatus('Supabaseへ保存しています…');
    try {
      if (lpCardShouldDelete(reset,edited.length,lpCardReviewUrl===url,saved)) {
        const {data,error}=await supabaseClient.from(LP_CARD_TABLE)
          .delete().eq('event_url',url).select('event_url');
        if (error) throw error;
        if (!data?.some(row=>row.event_url===url)) throw Error('修正の解除を確認できませんでした');
        lpCardOverrides.delete(url);
      } else {
        const {data,error}=await supabaseClient.from(LP_CARD_TABLE)
          .upsert(payload,{onConflict:'event_url'})
          .select(LP_CARD_SELECT)
          .single();
        if (error) throw error;
        if (data?.event_url !== url || !Array.isArray(data.edited_fields)) throw Error('保存結果を確認できませんでした');
        lpCardOverrides.set(url,data);
      }
      // Fetch again from the server instead of relying solely on local state.
      lpCardLastFetch=0;
      if (!await lpCardRefresh(true)) throw Error('保存されましたが再取得できません：'+lpCardError);
      $('lpCardDialog').close();
      lpCloudApply();
      void loadCloudData();
      if(lpCardReviewUrl===url&&lpDevReviewLoaded){
        lpDevReviewRender();
        $('lpDevReviewStatus').textContent=lpCardOverrides.get(url)?.review_complete?
          '✅ 公式情報の確認完了を保存しました。':
          '✅ 修正済みの項目を未確認一覧へ反映しました。';
        lpCardReviewUrl='';
      }
    } catch(error) {
      lpCardSetStatus('⚠ 保存または再取得に失敗しました：'+(error?.message || error));
    } finally {
      lpCardBusy=false;
      buttons.forEach(x=>x.disabled=false);
    }
  }

  function lpCardInitUI() {
    const dialog=$('lpCardDialog'), form=$('lpCardForm');
    if (!dialog || !form) return;
    form.elements.namedItem('review_category')?.addEventListener('change',fillCatalogProductInputs);
    form.elements.namedItem('product_name')?.addEventListener('change',()=>normalizeCatalogProductInput(form));
    $('lpCardAddStore').addEventListener('click',()=>{
      const rows=lpCardStoreRead(false);
      if (rows.length>=LP_CARD_MAX_STORES) {
        lpCardSetStatus('⚠ 店舗は最大'+LP_CARD_MAX_STORES+'件まで追加できます。');
        return;
      }
      // On iPhone the previous auto-focus immediately opened the keyboard,
      // making the Add action appear to navigate into the name field.
      // Finish any existing input, append a row, and leave focus alone.
      const active=document.activeElement;
      if (active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) active.blur();
      rows.push({name:'',prefecture:''});
      lpCardStoreRender(rows);
      $('lpCardStoresFold').open=true;
      lpCardSetStatus('店舗を1件追加しました。店舗名と都道府県を入力後、「変更を保存」を押してください。');
    });
    const storePresetKey='toreca-radar-store-presets-v1';
    function readStorePresets(){
      try{
        const data=JSON.parse(localStorage.getItem(storePresetKey)||'{}');
        if(!data||typeof data!=='object'||Array.isArray(data))return {};
        return Object.fromEntries(Object.entries(data).filter(([name,rows])=>
          name.length<=80 && Array.isArray(rows) && rows.length>=2 && rows.length<=LP_CARD_MAX_STORES
        ).slice(0,30));
      }catch(error){return {};}
    }
    function refreshStorePresetOptions(){
      const select=$('lpCardStorePreset');
      if(!select)return;
      const chosen=select.value;
      select.innerHTML='<option value="">チェーンを選択</option>'+
        lpBuiltinStorePresetOptions()+
        Object.entries(readStorePresets()).map(([name,rows])=>
          '<option value="'+escape('custom:'+name)+'">'+escape(name)+'（'+rows.length+'店舗・この端末）</option>').join('');
      if([...select.options].some(x=>x.value===chosen))select.value=chosen;
    }
    $('lpCardApplyStorePreset').addEventListener('click',()=>{
      if(!isDeveloper() || !lpCardEditing)return;
      const chosen=$('lpCardStorePreset').value;
      const rawPreset=LP_BUILTIN_STORE_PRESETS[chosen]?.rows||
        (chosen.startsWith('custom:') ? readStorePresets()[chosen.slice(7)] : null);
      const preset=lotteryCanonicalStores(rawPreset);
      if(!Array.isArray(preset)||!preset.length){
        lpCardSetStatus('追加する店舗チェーンを選択してください。');
        return;
      }
      const current=lpCardStoreRead(false);
      // A bare chain label is a placeholder, not a 23rd participating store.
      // Replace it only after the developer explicitly verifies chain-wide scope.
      const replacePlaceholder=current.length===1&&(
        (chosen==='yellow-submarine'&&
          lpIsBareYellowChain(current[0].name)&&!current[0].prefecture)||
        (chosen==='geo-tochigi'&&
          lpIsBareGeoTochigiChain(current[0].name,current[0].prefecture))||
        (chosen==='tsutaya-tochigi'&&
          lpIsBareTsutayaTochigiChain(current[0].name,current[0].prefecture))
      );
      const retained=replacePlaceholder?[]:current;
      const key=x=>String(x.name||'').normalize('NFKC').replace(/\s+/g,'').toLowerCase()+
        '|'+String(x.prefecture||'');
      const existing=new Set(retained.filter(x=>x.name.trim()).map(key));
      const additions=preset.filter(x=>x&&typeof x.name==='string'&&x.name.trim()&&!existing.has(key(x)));
      if(retained.length+additions.length>LP_CARD_MAX_STORES){
        lpCardSetStatus('⚠ 最大100店舗を超えるため追加できません。');
        return;
      }
      if(!additions.length){
        lpCardSetStatus('選択した店舗はすでに一覧にあります。');
        return;
      }
      const builtin=LP_BUILTIN_STORE_PRESETS[chosen];
      const confirmation=builtin
        ? '公式の抽選案内で対象店舗を確認しましたか？\nこの操作を保存すると、'+
          builtin.label+'の候補'+preset.length+'店舗を今回の抽選対象として追加します。'+
          (replacePlaceholder?'チェーン名のみの仮登録は置き換えます。':'')+
          '実際の対象外店舗は保存前に削除してください。'
        : '選択した店舗を'+additions.length+'件追加しますか？既存店舗は残ります。';
      if(!confirm(confirmation))return;
      lpCardStoreRender(retained.concat(additions));
      $('lpCardStoresFold').open=true;
      lpCardSetStatus(additions.length+'店舗を追加しました。「変更を保存」で確定してください。');
    });
    $('lpCardSaveStorePreset').addEventListener('click',()=>{
      if(!isDeveloper()||!lpCardEditing)return;
      let rows;
      try{rows=lpCardStoreRead(true);}catch(error){lpCardSetStatus('⚠ '+error.message);return;}
      if(rows.length<2){lpCardSetStatus('テンプレート保存には2店舗以上必要です。');return;}
      const name=prompt('保存するチェーン名を入力してください（この端末のみ）');
      if(name===null)return;
      const label=name.trim();
      if(!label||label.length>80||label==='yellow-submarine'||label.includes(':')){
        lpCardSetStatus('⚠ チェーン名を確認してください。');return;
      }
      const presets=readStorePresets();
      if(Object.keys(presets).length>=30&&!Object.hasOwn(presets,label)){
        lpCardSetStatus('⚠ テンプレートは最大30件です。');return;
      }
      if(presets[label]&&!confirm('同じ名前のテンプレートを上書きしますか？'))return;
      presets[label]=rows;
      try{localStorage.setItem(storePresetKey,JSON.stringify(presets));}
      catch(error){lpCardSetStatus('⚠ 端末に保存できませんでした。');return;}
      refreshStorePresetOptions();
      $('lpCardStorePreset').value='custom:'+label;
      lpCardSetStatus(label+'（'+rows.length+'店舗）をこの端末に保存しました。');
    });
    refreshStorePresetOptions();
    $('lpCardStoreRows').addEventListener('click',event=>{
      const target=event.target.closest('button[data-lp-store-remove]');
      if (!target) return;
      const rows=lpCardStoreRead(false),index=Number(target.dataset.lpStoreRemove);
      if(!Number.isInteger(index)||index<0||index>=rows.length)return;
      rows.splice(index,1);
      lpCardStoreRender(rows);
      $('lpCardStoresFold').open=true;
      lpCardSetStatus('店舗を一覧から削除しました。反映するには「変更を保存」を押してください。');
    });
    $('lotteryView').addEventListener('click', event=>{
      const target=event.target.closest('button[data-lp-card-edit]');
      if (target) lpCardOpen(target.dataset.lpCardEdit);
    });
    form.addEventListener('submit', event=>{event.preventDefault();lpCardWrite(false);});
    $('lpCardReset').addEventListener('click',()=>lpCardWrite(true));
    $('lpCardHide').addEventListener('click',()=>lpCardVisibilityChange(lpCardEditing,true,true));
    $('lpCardRestore').addEventListener('click',()=>lpCardVisibilityChange(lpCardEditing,false,true));
    $('lpCardEditorTabs').addEventListener('click',event=>{
      const button=event.target.closest('button[data-lp-card-editor-tab]');
      if(button)lpCardSelectTab(button.dataset.lpCardEditorTab);
    });
    // Keyboard navigation across the two tab choices.
    $('lpCardEditorTabs').addEventListener('keydown',event=>{
      if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
      event.preventDefault();
      const tab=event.key==='Home'||event.key==='ArrowLeft'?'edit':'hidden';
      if(lpCardSelectTab(tab))$(tab==='edit'?'lpCardEditTab':'lpCardHiddenTab').focus();
    });
    $('lpCardHiddenTabClose').addEventListener('click',()=>dialog.close());
    $('lpCardHiddenModalList').addEventListener('click',event=>{
      const button=event.target.closest('button[data-lp-card-hidden-restore]');
      if(button&&isDeveloper())
        lpCardVisibilityChange(button.dataset.lpCardHiddenRestore,false,true);
    });
    $('lpCardHiddenList')?.addEventListener('click',event=>{
      const button=event.target.closest('button[data-lp-card-hidden-restore],button[data-lp-card-hidden-edit]');
      if(!button||!isDeveloper())return;
      if(button.dataset.lpCardHiddenRestore)
        lpCardVisibilityChange(button.dataset.lpCardHiddenRestore,false);
      else if(button.dataset.lpCardHiddenEdit)
        lpCardOpen(button.dataset.lpCardHiddenEdit);
    });
    // The archive is a nested fold inside the unified review panel.
    // Listen on that fold itself, rather than its parent developer accordion.
    $('lpCardHiddenPanel')?.addEventListener('toggle',event=>{
      if(event.currentTarget.open&&isDeveloper())lpCardRefresh(true);
    });
    $('lpCardCancel').addEventListener('click',()=>dialog.close());
    $('lpCardHistoryFold').addEventListener('toggle',lpCardHistoryLoad);
  }

  function lpCloudApply() {
    lotteryItems = lotteryBaseItems.map(base=>lpCardOverlay(lpLegacyApply(base)))
      .filter(Boolean).map(resolveLotteryProductMaster);
    if($('lpPrefecture'))renderLotteryPrefectures();
    if($('lotteryView')?.classList.contains('active'))renderLottery();
    else if(authUser && lotteryTrackUserId===authUser.id)renderLotteryTrackerSummary();
    if($('lotteryResultsView')?.classList.contains('active'))lpResultsRender();
    lpExtRenderAdmin();
    lpCardHiddenRender();
    if(lpCardEditing)lpCardVisibilityControls(lpCardEditing);
    window.TorecaUnifiedReview?.render?.();
  }

  async function lpCloudRefresh(force=false){
    if(!supabaseClient){
      lpCloudError='Supabase接続待ち';
      return false;
    }
    if(!force && lpCloudReady && Date.now()-lpCloudLastFetch<30000)return true;
    if(lpCloudLoading)return lpCloudLoading;
    lpCloudLoading=(async()=>{
      try{
        const {data,error}=await supabaseClient.from(LP_CLOUD_TABLE)
          .select('event_url,resolution,event_title,reason,evidence,updated_at')
          .limit(2000);
        if(error)throw error;
        lpCloudOverrides=new Map((data||[]).filter(x=>safeLotteryUrl(x.event_url))
          .map(x=>[x.event_url,x]));
        lpCloudReady=true;
        lpCloudError='';
        lpCloudLastFetch=Date.now();
        lpCloudApply();
        if(isDeveloper() && lpManualLoaded)lpManualRender();
        // Refresh the location management list when another device changes
        // the page status or the existing manual title correction.
        if(isDeveloper() && lpLocationListLoaded)lpLocationRender();
        return true;
      }catch(error){
        lpCloudReady=false;
        lpCloudError=error?.message||String(error);
        console.warn('抽選の手動修正情報を取得できません:',error);
        if(isDeveloper() && lpManualLoaded)lpManualRender();
        return false;
      }finally{lpCloudLoading=null;}
    })();
    return lpCloudLoading;
  }

  async function lpCloudSave(payload) {
    if(!isDeveloper()||!supabaseClient)throw Error('開発者のDiscordログインが必要です。');
    if(!lpCloudReady)throw Error('Supabaseの手動修正テーブルが利用できません。SQL設定を確認してください：'+lpCloudError);
    const {data,error}=await supabaseClient.from(LP_CLOUD_TABLE)
      .upsert(payload,{onConflict:'event_url'})
      .select('event_url,resolution,event_title,reason,evidence,updated_at')
      .single();
    if(error)throw Error(error.message);
    if(!data || data.event_url!==payload.event_url)throw Error('サーバーで保存が確認できませんでした');
    lpCloudOverrides.set(data.event_url,data);
    lpCloudLastFetch=0;
    lpCloudApply();
    if(isDeveloper() && lpManualLoaded)lpManualRender();
    return data;
  }

  async function lpCloudRemove(url) {
    if(!isDeveloper()||!supabaseClient||!lpCloudReady)throw Error('開発者権限・データベース接続を確認してください。');
    const {data,error}=await supabaseClient.from(LP_CLOUD_TABLE)
      .delete().eq('event_url',url).select('event_url');
    if(error)throw Error(error.message);
    if(!Array.isArray(data)||!data.some(row=>row.event_url===url))throw Error('対象の保存済み修正を削除できませんでした。');
    lpCloudOverrides.delete(url);
    lpCloudLastFetch=0;
    lpCloudApply();
    if(isDeveloper() && lpManualLoaded)lpManualRender();
  }

  // v21.48: Public location corrections; RLS protects developer-only writes.
  async function lpLocationRefresh(force=false){
    if(!supabaseClient){lpLocationError='Supabase接続待ち';return false;}
    if(!force&&lpLocationReady&&Date.now()-lpLocationLastFetch<30000)return true;
    if(lpLocationLoading)return lpLocationLoading;
    lpLocationLoading=(async()=>{
      try{
        const {data,error}=await supabaseClient.from(LP_LOCATION_TABLE)
          .select('event_url,store_name,prefecture,evidence,updated_at').limit(2000);
        if(error)throw error;
        lpLocationOverrides=new Map((data||[]).filter(x=>safeLotteryUrl(x.event_url))
          .map(x=>[x.event_url,x]));
        lpLocationReady=true;lpLocationError='';lpLocationLastFetch=Date.now();
        lpCloudApply();lpLocationRender();return true;
      }catch(error){
        lpLocationReady=false;lpLocationError=error?.message||String(error);
        console.warn('店舗・地域の修正データが取得できません:',error);
        lpLocationRender();return false;
      }finally{lpLocationLoading=null;}
    })();return lpLocationLoading;
  }
  async function lpLocationSave(row){
    if(!isDeveloper()||!supabaseClient||!lpLocationReady)
      throw Error('開発者ログインまたはクラウド接続を確認してください');
    const base=lotteryBaseItems.find(x=>x.url===row.event_url);
    if(!base||(Array.isArray(base.stores)&&base.stores.length>1))
      throw Error('複数店舗イベントは一括上書きできません');
    // Region-only corrections intentionally keep store_name NULL so the
    // collector's source name is not frozen by an unrelated prefecture edit.
    // Capture the already-identified single shop before saving the correction.
    const effective=lpLocationEffective(base);
    const shops=lotteryStoreEntries(effective);
    const verifiedSingleName=shops.length===1?String(shops[0].name||'').trim():'';
    const {data,error}=await supabaseClient.from(LP_LOCATION_TABLE)
      .upsert(row,{onConflict:'event_url'})
      .select('event_url,store_name,prefecture,evidence,updated_at').single();
    if(error)throw Error(error.message);
    if(!data||data.event_url!==row.event_url)throw Error('保存を確認できませんでした');
    lpLocationOverrides.set(data.event_url,data);lpLocationLastFetch=0;
    lpCloudApply();lpLocationRender();
    let masterMessage='';
    // The DB trigger only sees fields stored in the override, not the
    // public JSON. Register the verified pair through a developer-only RPC.
    // Never replace or invent a missing store name in the user-facing edit.
    if(!row.store_name&&LP_PREFECTURES.includes(row.prefecture)&&verifiedSingleName){
      try{
        const {data:registered,error:masterError}=await supabaseClient.rpc(
          'lottery_store_register_verified_region_v1',{
            p_event_url:data.event_url,
            p_store_name:verifiedSingleName,
            p_prefecture:data.prefecture
          }
        );
        if(masterError)throw masterError;
        masterMessage=registered===true
          ?' 🏬 店舗マスターにも反映しました。'
          :' ℹ 店舗マスターは未登録です（店舗名または地域を再確認してください）。';
      }catch(masterError){
        console.warn('Region-only store master sync not confirmed:',masterError);
        masterMessage=' ⚠ 店舗マスターへの反映は確認できませんでした。';
      }
    }
    return {masterMessage};
  }
  async function lpLocationRemove(url){
    if(!isDeveloper()||!supabaseClient||!lpLocationReady)
      throw Error('開発者ログインまたはクラウド接続を確認してください');
    const {data,error}=await supabaseClient.from(LP_LOCATION_TABLE)
      .delete().eq('event_url',url).select('event_url');
    if(error)throw Error(error.message);
    if(!Array.isArray(data)||!data.some(row=>row.event_url===url))
      throw Error('修正の解除を確認できませんでした');
    lpLocationOverrides.delete(url);lpLocationLastFetch=0;
    lpCloudApply();lpLocationRender();
  }

  function lotteryPublicVersion(data) {
    return Date.parse(data?.updated_at || data?.collected_at || '');
  }

  async function fetchLotteryPublicCatalog(path, quiet = false) {
    const previous = lotteryPublicCatalogs.get(path);
    const stamp = quiet ? '?minute=' + Math.floor(Date.now() / 60000) : '?refresh=' + Date.now();
    // Main's generated catalogs are available before the Pages deployment.
    // A local preview or fork keeps using its own same-origin files.
    const useRaw = window.location.origin === 'https://ttttt-9554.github.io';
    const sources = useRaw ? [LP_RAW_CATALOG + path.slice(2), path] : [path];
    let failure;
    for (const url of sources) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 7000);
      try {
        const response = await fetch(url + stamp, {cache:'no-store', signal:controller.signal});
        if (!response.ok) throw Error('HTTP ' + response.status);
        const body = await response.text();
        if (body === previous?.body) return previous;
        const data = JSON.parse(body);
        if (!Array.isArray(data?.items)) throw Error('公開JSONの形式が正しくありません');
        const version = lotteryPublicVersion(data), oldVersion = lotteryPublicVersion(previous?.data);
        if (Number.isFinite(oldVersion) && (!Number.isFinite(version) || version < oldVersion ||
            (version === oldVersion && previous.url !== path && url === path))) return previous;
        return {data, body, url};
      } catch (error) {
        failure = error;
      } finally {
        clearTimeout(timeout);
      }
    }
    throw failure;
  }

  function checkLotteryPublicUpdate() {
    return loadLotteryEvents(true, true);
  }

  async function loadLotteryEvents(force = false, quiet = false) {
    if (lotteryLoading) return lotteryLoading;
    if (!force && lotteryItems.length && Date.now() - lotteryLastFetch < LP_REFRESH_MS) {
      renderLottery(); return;
    }
    const button = $('lpRefresh');
    const status = $('lpLoadStatus');
    if (!quiet) {
      button.disabled = true;
      status.textContent = '抽選情報を取得しています…';
    }
    lotteryLoading = (async () => {
      try {
        const feeds = [LP_JSON_URL, LP_OTHER_JSON_URL];
        const results = await Promise.allSettled(feeds.map(path => fetchLotteryPublicCatalog(path, quiet)));
        let changed = false;
        const failed = [];
        results.forEach((result, index) => {
          const path = feeds[index];
          if (result.status === 'rejected') failed.push(index === 0 ? 'LivePocket' : '外部URL');
          else if (result.value !== lotteryPublicCatalogs.get(path)) {
            lotteryPublicCatalogs.set(path, result.value);
            changed = true;
          }
        });
        if (quiet && !changed) return;
        if (!lotteryPublicCatalogs.size) throw Error('公開URL一覧に接続できません');
        const data = lotteryPublicCatalogs.get(LP_JSON_URL)?.data;
        const external = (lotteryPublicCatalogs.get(LP_OTHER_JSON_URL)?.data.items || [])
          .filter(item => item && !isLivePocketEventUrl(item.url));
        const seen=new Set(),clean=[];
        for(const item of [...(data?.items || []),...external]){
          if(!item||!safeLotteryUrl(item.url)||seen.has(item.url))continue;
          seen.add(item.url);
          clean.push(item);
        }
        lotteryBaseItems=[...clean,...lpAppMergedItems()];
        if(supabaseClient && !quiet) {
          await Promise.all([lpExtRefresh(), lpCardRefresh(), lpAppRefresh()]);
        }
        lpCloudApply();
        lotteryLastFetch = Date.now();
        renderLotteryPrefectures();
        const update = data?.updated_at || data?.collected_at;
        const info = lotteryJapaneseDate(update);
        // JSON update time is not a proof that Actions has run recently.
        const viewedAt = new Intl.DateTimeFormat('ja-JP', {
          timeZone:'Asia/Tokyo', hour:'2-digit',minute:'2-digit',hour12:false
        }).format(new Date());
        const otherCount=clean.filter(x=>!isLivePocketEventUrl(x.url)).length;
        status.textContent = `取得済み ${clean.length}件（外部URL ${otherCount}件）`+
          (failed.length?' ／ 一部の取得に失敗（'+failed.join('・')+'）':'')+
          (info ? ` ／ LivePocket最終変更 ${info}（日本時間）` : '') +
          ` ／ 画面で最新データを取得 ${viewedAt}`;
        renderLottery();
        refreshLotteryOnsiteReports();
      } catch(error) {
        console.error('LivePocket取得エラー:',error);
        status.textContent = '抽選情報を読み込めませんでした。更新をお試しください：' + error.message +
          (lotteryItems.length ? '（最後に取得した一覧を表示中）' : '');
        renderLottery();
      } finally {
        if(!quiet)button.disabled = false;
        lotteryLoading = null;
      }
    })();
    return lotteryLoading;
  }

  function renderLotteryDiscordIntake() {
    const panel = $('lpDiscordIntake');
    if (!panel) return;
    function eventKey(value) {
      if (isLivePocketEventUrl(value)) return value.replace(/\/$/, '');
      if (!/^https:\/\/docs\.google\.com\/forms\/d\/(?:e\/)?[A-Za-z0-9_-]{20,180}\/(?:viewform|closedform)\/?(?:\?|$)/.test(value))
        return value;
      const url = new URL(value);
      if (url.hash || [...url.searchParams].some(([key,v]) =>
        !(key==='pli'&&v==='1') && !(['usp','embedded','hl'].includes(key)&&v.length<=100))) return value;
      return url.origin + url.pathname.replace(/\/$/, '');
    }
    const known = new Set(lotteryBaseItems.map(item => eventKey(item.url)));
    for (const [url, row] of lpCardOverrides) if (row.is_hidden) known.add(eventKey(url));
    for (const [url, row] of lpExtOverrides) if (row.state==='excluded') known.add(eventKey(url));
    const cutoff = Date.now() - 2 * 60 * 60 * 1000;
    const items = authUser && !discordRoleAuthPending ? lotteryDiscordIntake.filter(item => {
      const key = eventKey(item.url);
      if (!lotteryRegionAllowed(item)) return false;
      if (!(lotteryDate(item.discord_posted_at) > cutoff) || known.has(key) ||
          !(isLivePocketEventUrl(item.url) ? lpCardReady : lpExtReady)) return false;
      known.add(key);
      return true;
    }) : [];
    panel.hidden = !items.length;
    $('lpDiscordIntakeCount').textContent = items.length + '件';
    const list = $('lpDiscordIntakeLinks');
    const html = items.map(item => {
      const url = new URL(item.url);
      const label = isLivePocketEventUrl(item.url) ? 'LivePocket' : url.hostname;
      return '<li><a href="'+escape(item.url)+'" target="_blank" rel="noopener noreferrer">'+
        escape(label + url.pathname.slice(0, 80))+' ↗</a> <small>'+
        escape(lotteryJapaneseDate(item.discord_posted_at))+' 投稿</small></li>';
    }).join('');
    if (list.innerHTML !== html) list.innerHTML = html;
  }

  async function lpDiscordIntakeRefresh() {
    const owner = authUser?.id;
    if (!supabaseClient || !owner || discordRoleAuthPending) return;
    if (lotteryDiscordIntakeLoading) return lotteryDiscordIntakeLoading;
    lotteryDiscordIntakeLoading = (async () => {
      try {
        const {data, error} = await supabaseClient.from(LP_DISCORD_INTAKE_TABLE)
          .select('url,discord_posted_at').order('discord_posted_at',{ascending:false}).limit(200);
        if (error || authUser?.id !== owner || discordRoleAuthPending) return;
        lotteryDiscordIntake = (data || []).filter(item => item && safeLotteryUrl(item.url));
        renderLotteryDiscordIntake();
      } catch (_) {
        // Keep the existing previews when a background request fails.
      } finally {
        lotteryDiscordIntakeLoading = null;
      }
    })();
    return lotteryDiscordIntakeLoading;
  }

  function lotteryStatusText(state, item) {
    if (state === 'unknown') return Number.isFinite(lotteryDate(item.application_end_at)) ? '受付状況未確認' : '応募期限未確認';
    return ({open:'受付中',upcoming:'開始前',closed:'受付終了',unavailable:'ページなし（手動確認）'})[state] || '応募状況未確認';
  }

  function lotteryCategoryText(value) {
    return ({pokemon:'ポケカ',onepiece:'ワンピース',yugioh:'遊戯王',unionarena:'ユニオンアリーナ',unknown:'未分類'})[value] || value;
  }


  // v21.59: Human review for external sites with incompatible page structures.
  // These overlays do not mutate the GitHub-collected URLs or user histories.
  async function lpExtRefresh(force=false){
    if(!supabaseClient){lpExtError='Supabase接続待ち';lpExtRenderAdmin();return false;}
    if(!force&&lpExtReady&&Date.now()-lpExtLastFetch<30000)return true;
    if(lpExtLoading)return lpExtLoading;
    lpExtLoading=(async()=>{
      try{
        const {data,error}=await supabaseClient.from(LP_EXT_OVERRIDE_TABLE)
          .select('event_url,state,event_title,store_name,prefecture,stores,review_category,product_type,application_start_at,application_end_at,exclusion_reason,updated_at')
          .limit(5000);
        if(error)throw error;
        lpExtOverrides=new Map((data||[]).filter(x=>safeLotteryUrl(x.event_url)&&
          !isLivePocketEventUrl(x.event_url)).map(x=>[x.event_url,x]));
        lpExtReady=true;lpExtError='';lpExtLastFetch=Date.now();
        lpCloudApply();
        return true;
      }catch(error){
        lpExtError=String(error?.message||error);
        console.warn('外部抽選の手動修正情報を取得できません:',error);
        lpExtRenderAdmin();
        return false;
      }finally{lpExtLoading=null;}
    })();
    return lpExtLoading;
  }

  // v21.69: This refreshes the PUBLISHED Discord URL catalog and all manual
  // overlays. GitHub Actions collects Discord posts separately.
  let lpExtPublishedRefreshBusy=false;
  async function lpExtRefreshPublished(){
    const button=$('lpExtRefresh'),feedback=$('lpExtRefreshFeedback');
    if(!button||!feedback||lpExtPublishedRefreshBusy)return false;
    if(!isDeveloper()){
      feedback.textContent='⚠ 開発者アカウントでログインしてください。';
      return false;
    }
    lpExtPublishedRefreshBusy=true;
    const buttonLabel=button.textContent;
    button.disabled=true;
    button.setAttribute('aria-busy','true');
    button.textContent='取得中…';
    feedback.textContent='🔄 GitHubで公開されている外部抽選URLを取得しています…';
    // Without a timeout, a stalled iPhone connection can leave the button
    // disabled indefinitely and look as if tapping it had no effect.
    try{
      if(!supabaseClient)throw Error('Supabase接続待ちです。ログイン状態を確認してください');
      if(lotteryLoading){
        let waitTimer=null;
        try{
          await Promise.race([lotteryLoading,new Promise((_,reject)=>{
            waitTimer=setTimeout(()=>reject(Error('既存の抽選データ取得が完了しません。画面を更新してください')),15000);
          })]);
        }finally{if(waitTimer!==null)clearTimeout(waitTimer);}
      }
      const catalog=await fetchLotteryPublicCatalog(LP_OTHER_JSON_URL);
      const data=catalog.data;
      const fresh=new Map();
      for(const item of data.items){
        if(!item||!safeLotteryUrl(item.url)||isLivePocketEventUrl(item.url))continue;
        if(!fresh.has(item.url))fresh.set(item.url,item);
      }
      feedback.textContent='🔄 外部URL '+fresh.size+'件を取得しました。手動修正情報を再照合しています…';
      const updated=await Promise.all([
        lpExtRefresh(true),lpCloudRefresh(true),lpLocationRefresh(true),lpCardRefresh(true)
      ]);
      if(updated.some(ok=>!ok))throw Error('保存済みの修正情報を再取得できませんでした。接続状況を確認してください');
      const old=new Map(lotteryBaseItems.filter(item=>item&&
        !isLivePocketEventUrl(item.url)&&!item.app_lottery).map(item=>[item.url,item]));
      const additions=[...fresh.keys()].filter(url=>!old.has(url)).length;
      const removed=[...old.keys()].filter(url=>!fresh.has(url)).length;
      const changed=[...fresh].filter(([url,item])=>old.has(url)&&
        JSON.stringify(old.get(url))!==JSON.stringify(item)).length;
      // Only replace local data AFTER both published JSON and Supabase reads succeed.
      // Existing LivePocket items, personal application states and edits survive.
      lotteryBaseItems=[
        ...lotteryBaseItems.filter(item=>item&&(isLivePocketEventUrl(item.url)||item.app_lottery)),
        ...fresh.values()
      ];
      lotteryPublicCatalogs.set(LP_OTHER_JSON_URL,catalog);
      lotteryLastFetch=Date.now();
      lpCloudApply();
      renderLotteryPrefectures();
      const stamp=new Intl.DateTimeFormat('ja-JP',{
        timeZone:'Asia/Tokyo',hour:'2-digit',minute:'2-digit',second:'2-digit',
        hour12:false
      }).format(new Date());
      const publishedAt=lotteryJapaneseDate(data.collected_at);
      feedback.textContent='✅ '+stamp+' 再取得完了：外部URL '+fresh.size+
        '件 ／ 新規 '+additions+'件 ／ 内容更新 '+changed+'件 ／ 掲載終了 '+removed+'件'+
        (publishedAt?' ／ Discord収集日時 '+publishedAt+'（日本時間）':' ／ Discord収集日時は不明')+
        '。件数が同じでも取得は完了しています。新しいDiscord投稿の収集はGitHub Actionsで別途実行されます。';
      return true;
    }catch(error){
      const reason=error?.name==='AbortError'
        ? '通信がタイムアウトしました。接続を確認して再実行してください'
        : String(error?.message||error);
      feedback.textContent='⚠ 再取得に失敗：'+reason+'。表示中の一覧は保持しています。';
      console.warn('外部抽選の最新情報を取得できません:',error);
      return false;
    }finally{
      lpExtPublishedRefreshBusy=false;
      button.disabled=false;
      button.removeAttribute('aria-busy');
      button.textContent=buttonLabel;
    }
  }

    function lpExtDateInput(iso){
    // datetime-local cannot represent a date whose time was not supplied.
    if(/^\d{4}-\d{2}-\d{2}$/.test(iso||''))return '';
    const ms=Date.parse(iso||'');
    if(!Number.isFinite(ms))return '';
    return new Intl.DateTimeFormat('sv-SE',{
      timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit',
      hour:'2-digit',minute:'2-digit',hour12:false
    }).format(new Date(ms)).replace(' ','T');
  }

  function lpExtDateSave(value){
    if(!value)return null;
    if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value))
      throw Error('応募日時の入力形式を確認してください。');
    const date=new Date(value+':00+09:00');
    if(!Number.isFinite(date.getTime()))throw Error('応募日時が正しくありません。');
    if(lpExtDateInput(date.toISOString())!==value)
      throw Error('存在しない日時が入力されています。');
    return date.toISOString();
  }


  // v21.141: Multiple external stores are represented by name and prefecture.
  // The legacy scalar columns remain synchronized for older app versions.
  const LP_EXT_MAX_STORES=100;
  function lpExtNormalizeStores(raw){
    if(!Array.isArray(raw))return [];
    return raw.slice(0,LP_EXT_MAX_STORES).filter(x=>x&&typeof x==='object')
      .map(x=>({name:String(x.name||'').trim().slice(0,200),
        prefecture:String(x.prefecture||'').trim()}))
      .filter(x=>x.name);
  }
  function lpExtStoredStores(row,base){
    if(row){
      if(Array.isArray(row.stores)){
        const source=lpExtNormalizeStores(row.stores);
        const stores=globalThis.window?.TorecaStoreAliases?.canonicalizeStores?.(source)||source;
        if(stores.length)return stores;
        if(!row.store_name&&!row.prefecture)return [];
      }
      if(row.store_name||row.prefecture){
        const original={name:String(row.store_name||''),prefecture:String(row.prefecture||'')};
        const canonical=globalThis.window?.TorecaStoreAliases?.resolve?.(original)||original;
        return [{name:canonical.name,prefecture:canonical.prefecture}];
      }
      return [];
    }
    return lotteryStoreEntries(base||{});
  }
  function lpExtStoreRowHtml(row={}){
    const canonical=globalThis.window?.TorecaStoreAliases?.resolve?.(row)||row;
    const name=String(canonical?.name||'').slice(0,200);
    const area=String(canonical?.prefecture||'');
    return '<div class="lp-ext-store-row" data-lp-ext-store-row>'+
      '<div class="lp-ext-store-grid">'+
       '<label>店舗名<input data-lp-ext-store-name maxlength="200" autocomplete="off" '+
       'placeholder="店舗名（未確認なら空欄）" value="'+escape(name)+'"></label>'+
       '<label>都道府県<select data-lp-ext-store-pref>'+
        '<option value="">未確認</option>'+
        LP_MANUAL_AREAS.map(x=>'<option value="'+escape(x)+'"'+
        (area===x?' selected':'')+'>'+escape(x)+'</option>').join('')+
       '</select></label></div>'+
       '<button type="button" class="lp-ext-store-remove" data-lp-ext-store-remove>この店舗を削除</button>'+
      '</div>';
  }
  function lpExtStoreUpdateControls(){
    const rows=[...$('lpExtStores').querySelectorAll('[data-lp-ext-store-row]')];
    rows.forEach((row,index)=>{
      const button=row.querySelector('[data-lp-ext-store-remove]');
      if(button){
        button.disabled=rows.length<=1;
        button.setAttribute('aria-label',(index+1)+'件目の店舗を削除');
      }
    });
    $('lpExtStoreCount').textContent=rows.length+'件';
    $('lpExtStoreAdd').disabled=rows.length>=LP_EXT_MAX_STORES;
  }
  function lpExtStoreRender(rows){
    const stores=lpExtNormalizeStores(rows);
    const initial=stores.length?stores:
      (Array.isArray(rows)&&rows.length&&rows[0]?.prefecture
       ?[{name:'',prefecture:String(rows[0].prefecture)}]
       :[{name:'',prefecture:''}]);
    $('lpExtStores').innerHTML=initial.map(lpExtStoreRowHtml).join('');
    lpExtStoreUpdateControls();
  }
  function lpExtApplyStorePreset(){
    if(!isDeveloper()||lpExtBusy||!lpExtEditing)return;
    const message=$('lpExtEditorStatus');
    const chosen=$('lpExtStorePreset')?.value||'';
    const builtin=LP_BUILTIN_STORE_PRESETS[chosen];
    const preset=builtin?lotteryCanonicalStores(builtin.rows):[];
    if(!builtin||!Array.isArray(preset)||!preset.length){
      message.textContent='追加する店舗チェーンを選択してください。';
      return;
    }
    const current=[...$('lpExtForm').querySelectorAll('[data-lp-ext-store-row]')].map(row=>({
      name:String(row.querySelector('[data-lp-ext-store-name]')?.value||'').trim(),
      prefecture:String(row.querySelector('[data-lp-ext-store-pref]')?.value||'').trim()
    }));
    if(current.some(store=>!store.name&&store.prefecture)){
      message.textContent='都道府県だけ入力した店舗があります。店舗名を入力するか、その行を削除してから一括追加してください。';
      return;
    }
    const retained=current.filter(store=>store.name);
    const seen=new Set(retained.map(lpPresetStoreKey));
    const additions=preset.filter(store=>{
      if(!store?.name)return false;
      const key=lpPresetStoreKey(store);
      if(seen.has(key))return false;
      seen.add(key);
      return true;
    });
    if(!additions.length){
      message.textContent='選択したチェーンの店舗はすでに一覧にあります。';
      return;
    }
    if(retained.length+additions.length>LP_EXT_MAX_STORES){
      message.textContent='⚠ 最大100店舗を超えるため追加できません。';
      return;
    }
    lpExtStoreRender(retained.concat(additions));
    message.textContent='✅ '+builtin.label+'から'+additions.length+
      '店舗を追加しました。確認・調整後「編集内容を保存」で確定してください。';
  }

  function lpExtValidatedStores(rows){
    if(!Array.isArray(rows)||rows.length<1||rows.length>LP_EXT_MAX_STORES)
      throw Error('対象店舗は1〜100件の範囲で登録してください。');
    const stores=[],seen=new Set();
    let fallbackArea='';
    for(const raw of rows){
      const name=String(raw?.name||'').trim();
      const area=String(raw?.prefecture||'').trim();
      if(name.length>200)throw Error('店舗名は200文字以内で入力してください。');
      if(area&&!LP_MANUAL_AREAS.includes(area))
        throw Error('対象店舗の都道府県を確認してください。');
      if(!name){
        if(area&&rows.length!==1)
          throw Error('都道府県を入力した店舗は店舗名も入力してください。');
        if(area)fallbackArea=area;
        continue;
      }
      const canonical=globalThis.window?.TorecaStoreAliases?.resolve?.({name,prefecture:area})||
        {name,prefecture:area};
      const key=canonical.name.normalize('NFKC').toLocaleLowerCase('ja-JP')+'|'+canonical.prefecture;
      if(seen.has(key))throw Error('同じ店舗と都道府県が重複しています。');
      seen.add(key);
      stores.push({name:canonical.name,prefecture:canonical.prefecture});
    }
    return {stores,store_name:stores[0]?.name||null,
      prefecture:stores[0]?.prefecture||fallbackArea||null};
  }

  function lpExtFormRow(){
    const form=$('lpExtForm'),url=lpExtEditing;
    if(!form||!url||!safeLotteryUrl(url)||isLivePocketEventUrl(url))
      throw Error('外部抽選URLが不正です。');
    const val=name=>String(form.elements.namedItem(name)?.value||'').trim();
    const title=val('event_title'),category=val('review_category'),
      type=val('product_type'),reason=val('exclusion_reason');
    if(title.length>200||reason.length>300)
      throw Error('入力した文字数が上限を超えています。');
    const storeData=lpExtValidatedStores(
      [...form.querySelectorAll('[data-lp-ext-store-row]')].map(row=>({
        name:row.querySelector('[data-lp-ext-store-name]')?.value||'',
        prefecture:row.querySelector('[data-lp-ext-store-pref]')?.value||''
      }))
    );
    if(!['pokemon','onepiece','yugioh','unknown'].includes(category)||
       !['unknown','pack','deck'].includes(type))throw Error('ジャンル・商品区分が不正です。');
    const start=lpExtDateSave(val('application_start_at')),
      end=lpExtDateSave(val('application_end_at'));
    if(start&&end&&Date.parse(start)>Date.parse(end))
      throw Error('応募開始日時は締切日時より前にしてください。');
    return {event_url:url,event_title:title||null,...storeData,
      review_category:category,product_type:type,
      application_start_at:start,application_end_at:end,exclusion_reason:reason||null};
  }

  function lpExtRenderAdmin(){
    const root=$('lpExtManage'),list=$('lpExtManageList'),status=$('lpExtManageStatus');
    if(!root||!list||!status)return;
    root.hidden=!isDeveloper();
    if(!isDeveloper())return;
    // Keep sections the user expanded open across saves and background refreshes.
    const editedOpen=$('lpExtEdited')?.open===true;
    const excludedOpen=$('lpExtExcluded')?.open===true;
    const input=String($('lpExtSearch')?.value||'').trim().toLocaleLowerCase('ja-JP');
    const candidates=new Map(lotteryBaseItems.filter(x=>x&&!x.app_lottery&&!isLivePocketEventUrl(x.url))
      .map(x=>[x.url,x]));
    for(const [url,row] of lpExtOverrides)
      if(!candidates.has(url))candidates.set(url,{
        url,source_site:'以前の収集URL',event_title:row.event_title||'',store_name:row.store_name||''
      });
    const all=[...candidates.values()];
    const matched=all.filter(item=>{
      if(!input)return true;
      const row=lpExtOverrides.get(item.url);
      return [item.url,item.event_title,item.store_name,item.source_site,
        row?.event_title,row?.store_name,row?.prefecture,row?.exclusion_reason,
        ...(Array.isArray(row?.stores)?row.stores.flatMap(x=>[x?.name,x?.prefecture]):[])]
        .filter(Boolean).join(' ').toLocaleLowerCase('ja-JP').includes(input);
    }).sort((a,b)=>(lotteryFirstSeenTime(b)||0)-(lotteryFirstSeenTime(a)||0));
    const pending=matched.filter(item=>!lpExtOverrides.has(item.url));
    const edited=matched.filter(item=>{
      const row=lpExtOverrides.get(item.url);
      return row&&row.state!=='excluded';
    });
    const excluded=matched.filter(item=>lpExtOverrides.get(item.url)?.state==='excluded');
    const totalExcluded=all.filter(item=>lpExtOverrides.get(item.url)?.state==='excluded').length;
    const totalEdited=all.filter(item=>{
      const row=lpExtOverrides.get(item.url);
      return row&&row.state!=='excluded';
    }).length;
    status.textContent=(lpExtError?'⚠ 保存先：'+lpExtError+' ／ ':'')+
      '未編集 '+(all.length-totalEdited-totalExcluded)+'件 ／ 編集済み '+totalEdited+
      '件 ／ 除外済み '+totalExcluded+'件'+
      (input?' ／ 検索結果 '+matched.length+'件':'');
    function card(item){
      const row=lpExtOverrides.get(item.url);
      const hidden=row?.state==='excluded';
      const title=row?.event_title||item.event_title||item.source_site||'イベント名未確認';
      return '<div class="lp-ext-admin-row">'+
        '<div><strong>'+escape(title)+'</strong>'+
          '<p>'+escape(item.url)+'</p>'+
          (hidden?'<strong class="lp-ext-excluded">🚫 一覧から除外中</strong>':
            row?'<small>✏ 手動修正あり</small>':'<small>未確認</small>')+
          (row?.exclusion_reason?'<p>理由：'+escape(row.exclusion_reason)+'</p>':'')+
        '</div><button type="button" data-lp-ext-edit="'+escape(item.url)+'">'+
          (hidden?'編集・復元':'編集・除外')+'</button></div>';
    }
    list.innerHTML=
      '<section class="lp-ext-unchecked" aria-label="未編集の外部URL">'+
        '<h4>📝 未編集 <span>'+pending.length+'件</span></h4>'+
        (pending.length?pending.slice(0,lpExtListLimit).map(card).join(''):
          '<p class="hint">未編集の外部URLはありません。</p>')+
      '</section>'+
      '<details id="lpExtEdited" class="lp-ext-fold"'+
        ((editedOpen||!!input)&&edited.length?' open':'')+'>'+
        '<summary>✅ 編集済み <span>'+edited.length+'件</span></summary>'+
        '<div class="lp-ext-fold-content">'+
          (edited.length?edited.slice(0,lpExtListLimit).map(card).join(''):
            '<p class="hint">編集済みの外部URLはありません。</p>')+
        '</div>'+
      '</details>'+
      '<details id="lpExtExcluded" class="lp-ext-fold"'+
        ((excludedOpen||!!input)&&excluded.length?' open':'')+'>'+
        '<summary>🚫 除外済み <span>'+excluded.length+'件</span></summary>'+
        '<div class="lp-ext-fold-content">'+
          (excluded.length?excluded.slice(0,lpExtListLimit).map(card).join(''):
            '<p class="hint">除外済みの外部URLはありません。</p>')+
        '</div>'+
      '</details>';
    const more=$('lpExtMore');
    if(more)more.hidden=[pending,edited,excluded].every(items=>items.length<=lpExtListLimit);
  }

  // Schedule corrections are shared with the regular lottery card editor.
  // Compare the values displayed at open time so untouched collected dates
  // continue to inherit updates instead of becoming frozen manual overrides.
  function lpExtSchedulePatch(form,initial){
    if(!LOTTERY_SHARED_SCHEDULE_FIELDS.every(field=>form.elements.namedItem(field)))return {};
    const schedule=lotterySharedSchedulePayload(form);
    return Object.fromEntries(LOTTERY_SHARED_SCHEDULE_FIELDS
      .filter(field=>(schedule[field]||'')!==(initial[field]||''))
      .map(field=>[field,schedule[field]]));
  }

  async function lpExtOpen(url){
    if(!isDeveloper()||!safeLotteryUrl(url)||isLivePocketEventUrl(url))return;
    const base=lotteryBaseItems.find(x=>x.url===url);
    const row=lpExtOverrides.get(url);
    if(!base&&!row)return;
    if(!lpExtReady){
      alert('手動修正の保存先を取得できていません。再読み込みしてください。'+lpExtError);
      return;
    }
    if(!lpCardReady&&!await lpCardRefresh(true)){
      alert('発表日・購入期間の修正情報を取得できません。再読み込みしてください。'+lpCardError);
      return;
    }
    if(!isDeveloper())return;
    lpExtEditing=url;
    const form=$('lpExtForm'),dialog=$('lpExtDialog');
    if(!form||!dialog)return;
    form.reset();
    const sourceLink=$('lpExtEditingUrl');
    sourceLink.href=url;
    sourceLink.textContent='🔗 元の抽選ページを開く ↗\n'+url;
    const set=(name,value)=>{form.elements.namedItem(name).value=value||'';};
    set('event_title',row?row.event_title:(base?.event_title_provisional?'':base?.event_title));
    lpExtStoreRender(lpExtStoredStores(row,base));
    set('review_category',row?.review_category||base?.review_category||'unknown');
    set('product_type',row?.product_type||base?.pokemon_map_type||'unknown');
    set('application_start_at',lpExtDateInput(row?row.application_start_at:base?.application_start_at));
    set('application_end_at',lpExtDateInput(row?row.application_end_at:base?.application_end_at));
    const scheduleItem=lpCardOverlay(base||{url});
    lpExtScheduleInitial=Object.fromEntries(LOTTERY_SHARED_SCHEDULE_FIELDS.map(field=>[
      field,lotterySharedScheduleValue(scheduleItem,field)
    ]));
    for(const field of LOTTERY_SHARED_SCHEDULE_FIELDS){
      const input=form.elements.namedItem(field);
      if(input)input.value=lpExtScheduleInitial[field]||'';
    }
    set('exclusion_reason',row?.exclusion_reason);
    $('lpExtDelete').hidden=row?.state==='excluded';
    $('lpExtRestore').hidden=row?.state!=='excluded';
    $('lpExtReset').hidden=!row;
    $('lpExtEditorStatus').textContent=row?.state==='excluded'
      ? '🚫 除外済みです。編集して保存しても「復元」を押すまで非表示のままです。'
      : '確認できた情報だけを入力してください。未確認の項目は空欄にできます。';
    dialog.showModal();
    // Focus a non-editable heading: iOS must not open its keyboard automatically.
    $('lpExtDialogTitle')?.focus({preventScroll:true});
  }

  async function lpExtWrite(mode){
    if(!isDeveloper()||lpExtBusy||!supabaseClient||!lpExtReady)return;
    const message=$('lpExtEditorStatus');
    let payload,schedulePatch={};
    try{
      payload=lpExtFormRow();
      if(mode!=='reset')schedulePatch=lpExtSchedulePatch($('lpExtForm'),lpExtScheduleInitial);
    }
    catch(error){message.textContent='⚠ '+(error.message||error);return;}
    const old=lpExtOverrides.get(payload.event_url);
    if(mode==='exclude'){
      if(!confirm('このURLを全ユーザーの抽選一覧から除外しますか？ 再収集されても復活せず、あとで復元できます。'))return;
    }else if(mode==='reset'){
      if(!old)return;
      if(!confirm('外部抽選の手動修正と除外状態を解除しますか？ カード編集と共通の発表日・購入期間の修正は維持されます。'))return;
    }
    lpExtBusy=true;
    const buttons=[...$('lpExtForm').querySelectorAll('button')];
    buttons.forEach(x=>x.disabled=true);
    message.textContent='🔄 Supabaseに保存しています…';
    try{
      const url=payload.event_url;
      if(mode==='reset'){
        const {data,error}=await supabaseClient.from(LP_EXT_OVERRIDE_TABLE)
          .delete().eq('event_url',url).select('event_url');
        if(error)throw error;
        if(!Array.isArray(data)||!data.some(x=>x.event_url===url))
          throw Error('手動修正の解除が確認できませんでした');
        lpExtOverrides.delete(url);
      }else{
        payload.state=mode==='exclude'?'excluded':
          mode==='restore'?'active':old?.state||'active';
        payload.exclusion_reason=payload.state==='excluded'
          ?payload.exclusion_reason||old?.exclusion_reason||null:null;
        if(Object.keys(schedulePatch).length){
          const {data,error}=await supabaseClient.rpc('lottery_save_external_schedule_v1',
            {p_external:payload,p_schedule:schedulePatch});
          if(error)throw error;
          if(data?.external?.event_url!==url||data.external.state!==payload.state||
            data?.card?.event_url!==url||!Array.isArray(data.card.edited_fields))
            throw Error('発表日・購入期間の保存結果が確認できませんでした');
          if(lpCardLoading)await lpCardLoading;
          if(lpExtLoading)await lpExtLoading;
          lpExtOverrides.set(url,data.external);
          lpCardOverrides.set(url,data.card);
          lpCardLastFetch=0;
        }else{
          const {data,error}=await supabaseClient.from(LP_EXT_OVERRIDE_TABLE)
            .upsert(payload,{onConflict:'event_url'})
            .select('event_url,state,event_title,store_name,prefecture,stores,review_category,product_type,application_start_at,application_end_at,exclusion_reason,updated_at').single();
          if(error)throw error;
          if(!data||data.event_url!==url||data.state!==payload.state)
            throw Error('保存結果が確認できませんでした');
          lpExtOverrides.set(url,data);
        }
      }
      lpExtLastFetch=Date.now();
      $('lpExtDialog').close();
      lpCloudApply();
      $('lpExtManageStatus').textContent='✅ 保存しました。ほかの利用者にも反映されます。';
    }catch(error){
      message.textContent='⚠ 保存に失敗しました：'+(error?.message||error);
    }finally{
      lpExtBusy=false;
      buttons.forEach(x=>x.disabled=false);
    }
  }

  function lpExtInitUI(){
    const root=$('lpExtManage'),dialog=$('lpExtDialog');
    if(!root||!dialog)return;
    if($('lpExtStorePreset'))
      $('lpExtStorePreset').innerHTML='<option value="">チェーンを選択</option>'+
        lpBuiltinStorePresetOptions();
    $('lpExtApplyStorePreset')?.addEventListener('click',lpExtApplyStorePreset);
    $('lpExtStoreAdd').addEventListener('click',()=>{
      const root=$('lpExtStores');
      if(root.querySelectorAll('[data-lp-ext-store-row]').length>=LP_EXT_MAX_STORES)return;
      root.insertAdjacentHTML('beforeend',lpExtStoreRowHtml());
      lpExtStoreUpdateControls();
    });
    $('lpExtStores').addEventListener('click',event=>{
      const remove=event.target.closest('[data-lp-ext-store-remove]');
      if(!remove||$('lpExtStores').querySelectorAll('[data-lp-ext-store-row]').length<=1)return;
      remove.closest('[data-lp-ext-store-row]')?.remove();
      lpExtStoreUpdateControls();
    });
    $('lpExtSearch').addEventListener('input',()=>{lpExtListLimit=80;lpExtRenderAdmin();});
    $('lpExtMore').addEventListener('click',()=>{lpExtListLimit+=80;lpExtRenderAdmin();});
    $('lpExtRefresh').addEventListener('click',lpExtRefreshPublished);
    $('lpExtManageList').addEventListener('click',event=>{
      const target=event.target.closest('button[data-lp-ext-edit]');
      if(target)void lpExtOpen(target.dataset.lpExtEdit);
    });
    $('lotteryView').addEventListener('click',event=>{
      const target=event.target.closest('button[data-lp-ext-edit]');
      if(target)void lpExtOpen(target.dataset.lpExtEdit);
    });
    $('lpExtForm').addEventListener('submit',event=>{
      event.preventDefault();lpExtWrite('save');
    });
    $('lpExtDelete').addEventListener('click',()=>lpExtWrite('exclude'));
    $('lpExtRestore').addEventListener('click',()=>lpExtWrite('restore'));
    $('lpExtReset').addEventListener('click',()=>lpExtWrite('reset'));
    $('lpExtCancel').addEventListener('click',()=>dialog.close());
    lpExtRenderAdmin();
  }

  function lotteryCardChainName(stores){
    const names=(stores||[]).map(store=>String(store?.name||'').trim()).filter(Boolean);
    if(names.length<2)return '';
    const normalize=name=>String(name).normalize('NFKC')
      .toLocaleLowerCase('ja-JP').replace(/[\s　・･._－（）()【】「」-]+/g,'')
      .replace(/^イエサブ/,'イエローサブマリン');
    const normalized=names.map(normalize);
    // GEO's Tochigi-only chain uses a more specific label, while each
    // participating store stays separately addressable for maps and statistics.
    if(normalized.every(name=>name.startsWith('geo')||name.startsWith('ゲオ'))&&
      stores.every(store=>String(store?.prefecture||'').trim()==='栃木県'))
      return 'GEO 栃木';
    // Keep the Big One TSUTAYA Sakura branch in the same Tochigi chain.
    if(normalized.every(name=>name.startsWith('tsutaya')||
      name.startsWith('ビッグワンtsutaya'))&&
      stores.every(store=>String(store?.prefecture||'').trim()==='栃木県'))
      return 'TSUTAYA 栃木';
    const chains=[
      ['イエローサブマリン',['イエローサブマリン']],
      ['WonderGOO',['wondergoo','ワンダーグー']],
      ['TSUTAYA',['tsutaya','蔦屋書店']],
      ['古本市場',['古本市場','ふるいち']],
      ['ゲオ',['ゲオ','geo']],
      ['カードラボ',['カードラボ']],
      ['ホビーステーション',['ホビーステーション','ホビステ']],
      ['ドラゴンスター',['ドラゴンスター']],
      ['ブックオフ',['bookoff','ブックオフ']],
      ['駿河屋',['駿河屋']],
      ['ポケモンセンター',['ポケモンセンター']],
      ['ヨドバシカメラ',['ヨドバシカメラ']],
      ['ビックカメラ',['ビックカメラ']],
      ['ヤマダデンキ',['ヤマダデンキ']],
      ['トイザらス',['トイザらス']],
      ['フルコンプ',['フルコンプ']],
      ['カードボックス',['cardbox','カードボックス']],
      ['バトロコ',['バトロコ']],
      ['お宝創庫',['お宝創庫']]
    ];
    for(const [chain,aliases] of chains){
      if(normalized.every(name=>aliases.some(alias=>name.startsWith(normalize(alias)))))
        return chain;
    }
    // Unknown brands: show a shared name only when it is distinctive enough.
    // Otherwise avoid inventing a chain for unrelated participating stores.
    let common=names[0].normalize('NFKC');
    for(const name of names.slice(1)){
      const other=name.normalize('NFKC');
      let i=0;
      while(i<common.length&&i<other.length&&common[i]===other[i])i++;
      common=common.slice(0,i);
      if(!common)break;
    }
    common=common.trim().replace(/[\s　・･._－（）()【】「」-]+$/g,'');
    if(common.length<4||common.length>35||
       /^(?:カードショップ|トレカショップ|ホビーショップ|ゲームショップ|ショップ|トレカ|GAMESHOP|トレーディングカード|カード|ブックセンター)$/i.test(common))return '';
    return common;
  }

  // Results and lottery cards use the same effective, edited event title.
  function lotteryCardHeading(item) {
    const title=String(item?.event_title_provisional?'':item?.event_title||'').trim();
    if(title)return title;
    const external=!isLivePocketEventUrl(item?.url)&&!item?.app_lottery;
    return external?'外部サイト・抽選内容未確認':'イベント名を確認中';
  }

  function lotteryCardScheduleHtml(item) {
    const schedule = lotteryOfficialSchedule(item);
    const announcement = lotteryScheduleText(schedule.result_announcement_date, schedule.result_announcement_time);
    const purchase = lotteryPurchasePeriodText(schedule);
    const resultNote = announcement && item.store_notice_result_note ? '（'+item.store_notice_result_note+'）' : '';
    const purchaseNote = purchase && item.store_notice_purchase_note ? '（'+item.store_notice_purchase_note+'）' : '';
    let html = '';
    if (announcement || purchase || isLivePocketEventUrl(item.url)) {
      html = '<small>抽選発表日：'+escape(announcement + resultNote)+'</small>'+
        '<small>購入期間：'+escape(purchase + purchaseNote)+'</small>';
    }
    const paidFrom = lotteryScheduleText(lotteryScheduleDate(item.payment_start_date), lotteryScheduleTime(item.payment_start_time));
    const paidUntil = lotteryScheduleText(lotteryScheduleDate(item.payment_end_date), lotteryScheduleTime(item.payment_end_time));
    if (paidFrom && paidUntil) html += '<small>支払期間：'+escape(paidFrom+'～'+paidUntil)+'</small>';
    if (!purchase && item.pickup_period_note) html += '<small>引取期間：'+escape(item.pickup_period_note)+'</small>';
    const delivery = lotteryScheduleText(lotteryScheduleDate(item.delivery_start_date));
    if (delivery) html += '<small>お届け予定：'+escape(delivery)+'から順次</small>';
    return html;
  }

  function lotteryGoogleFormSourceHtml(item) {
    const livePost = item.google_forms_evidence==='official_post_and_form_screen';
    const screen = livePost || item.google_forms_evidence==='form_screen';
    let note = '';
    if (livePost) note = '受付期間は店舗の公式告知、発表日・受取期間はフォーム画面で確認しました。';
    else if (screen) note = 'フォーム画面で確認した情報です。';
    if (item.google_forms_last_error==='source_login_required') note += '元フォームの閲覧にはGoogleログインが必要です。';
    if (item.google_forms_last_error==='source_access_denied') note += '元フォームの閲覧は制限されています。';
    if (!note) return '';
    const url = item.google_forms_notice_url || '';
    const link = screen && /^https:\/\/x\.com\/[a-zA-Z0-9_]{1,15}\/status\/\d{15,22}$/.test(url)
      ? ' <a href="'+escape(url)+'" target="_blank" rel="noopener noreferrer">店舗の公式告知 ↗</a>' : '';
    return '<p class="lp-store-muted">'+escape(note)+link+'</p>';
  }

  function lotteryCard(item, state) {
    const stores = lotteryStoreEntries(item);
    const places = lotteryPrefectures(item);
    const external=!isLivePocketEventUrl(item.url)&&!item.app_lottery;
    const label = lotteryCardHeading(item);
    const typ = lotteryProductType(item);
    const kind = typ === 'pack' ? '拡張パック' : typ === 'deck' ? '構築デッキ' : typ === 'pack/deck' ? '商品区分が複数候補' : '';
    const when = item.application_end_at && Number.isFinite(lotteryDate(item.application_end_at))
      ? lotteryJapaneseDate(item.application_end_at) + ' 締切' : '応募締切：未確認';
    const start = Number.isFinite(lotteryDate(item.application_start_at)) ? lotteryJapaneseDate(item.application_start_at) :
      item.google_forms_verified_at&&item.google_forms_start_not_stated===true?'元ページに記載なし':'';
    let countdown = '';
    if (state === 'open' && !/^\d{4}-\d{2}-\d{2}$/.test(item.application_end_at||'')) {
      const minutes = Math.max(0, Math.floor((lotteryDate(item.application_end_at) - Date.now()) / 60000));
      const days = Math.floor(minutes / 1440);
      const hours = Math.floor((minutes % 1440) / 60);
      countdown = days ? ` ／ 残り${days}日${hours}時間` : ` ／ 残り${hours}時間${minutes % 60}分`;
    }
    const deadlineRemainingMs = /^\d{4}-\d{2}-\d{2}$/.test(item.application_end_at||'')
      ? NaN : lotteryDate(item.application_end_at) - Date.now();
    const urgent = state === 'open' && Number.isFinite(deadlineRemainingMs) && deadlineRemainingMs > 0 && deadlineRemainingMs < 86400000;
    const placeText = places.length ? places.join('・') : '都道府県未確認';
    const genre = lotteryListGenre(item);
    const yellowCandidates=lotteryCanonicalStores(LP_YELLOW_SUBMARINE_STORES);
    const chainReference = stores.length===1 && lpIsBareYellowChain(stores[0].name)
      ? '<details class="lp-store-details lp-chain-reference">'+
          '<summary>🏬 イエローサブマリン 登録済み'+yellowCandidates.length+'店舗（候補）</summary>'+
          '<p class="lp-store-muted">チェーンの登録店舗一覧です。'+
          'この抽選の対象店舗が'+yellowCandidates.length+'店すべてとは限りません。'+
          '応募店舗は公式案内で確認してください。</p>'+
          '<ul>'+yellowCandidates.map(row=>'<li>'+
            escape(row.name)+' <small>（'+escape(row.prefecture)+'）</small></li>').join('')+
          '</ul></details>' : '';
    const chainName = stores.length>1 ? lotteryCardChainName(stores) : '';
    const storeSummary = chainName
      ? '🏬 '+escape(chainName)+' <small>（対象店舗'+stores.length+'件）</small>'
      : '対象店舗 '+stores.length+'件（複数店舗）';
    // Show a single participating store directly, not behind an expand button.
    // The existing multi-store disclosure retains its full per-branch list.
    const list = stores.length>1 ? `
      <details class="lp-store-details">
        <summary>${storeSummary}</summary>
        <ul>${stores.map(x => `<li><span class="lp-store-map-name">${escape(x.name)} <small>（${escape(x.prefecture || '都道府県未確認')}）</small></span>${window.TorecaStoreUI?.storeBadge?.(x)||''}${window.TorecaStoreMaps?.render?.(x)||''}</li>`).join('')}</ul>
      </details>`
      : stores.length===1 ? `<div class="lp-store-details lp-single-store">
          <strong>🏬 対象店舗：${escape(stores[0].name)}</strong>
          <small>（${escape(stores[0].prefecture || '都道府県未確認')}）</small>
          ${window.TorecaStoreUI?.storeBadge?.(stores[0])||''}
          ${window.TorecaStoreMaps?.render?.(stores[0],item.prefecture)||''}
        </div>`
      : `<p class="lp-store-muted">対象店舗：未確認${places.length ? `（地域：${escape(placeText)}）` : ""}</p>`;
    // Shared link + private actions are rendered in a single card action row.
    const centerNotice = external && item.store_notice_verified_at &&
      /^https:\/\/shop\.pokemon\.co\.jp\/ja\/shop\//.test(item.store_notice_source_url || '');
    const lineApplication = centerNotice && /^https:\/\/miniapp\.line\.me\/\d{8,13}-[A-Za-z0-9]{5,16}\/events\/[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(item.application_url || '')
      ? item.application_url : '';
    const officialUrl = item.app_lottery ? item.app_lottery_source_url : (lineApplication || item.url);
    const officialLabel = item.app_lottery
      ? (item.manual_registration_method==='in_store'?'店頭応募の案内を確認':'アプリ公式案内を確認')
      : (lineApplication?'LINEで応募':external?'抽選URLを開いて確認':'公式ページで確認');
    const officialShort = item.app_lottery ? '↗ 案内' : (lineApplication?'↗ LINEで応募':external?'↗ 抽選':'↗ 公式');
    const officialAction = officialUrl
      ? '<a class="lp-official" data-lp-application-return="'+escape(item.url)+'" href="'+escape(officialUrl)+'" target="_blank" rel="noopener noreferrer" aria-label="'+escape(officialLabel)+'（新しいタブで開く）">'+
        '<span class="lp-action-full">'+escape(officialLabel)+' ↗</span>'+
        '<span class="lp-action-short" aria-hidden="true">'+escape(officialShort)+'</span></a>'
      : '';
    const officialNotice = item.app_lottery && !officialUrl
      ? (item.manual_registration_method==='in_store'
        ? '<p class="lp-store-muted">🏬 応募は対象店舗の店頭で行ってください。受付時間や必要書類は店舗でご確認ください。</p>'
        : '<p class="lp-store-muted">📱 応募は対象の公式アプリで行ってください。</p>')
      : '';
    return `<article data-lp-event-url="${escape(item.url)}" class="lp-card ${state === 'closed' || state === 'unavailable' ? 'lp-closed' : ''}${urgent ? ' lp-urgent-card' : ''}">
      <div class="lp-badges"><span class="lp-status lp-${state}">${lotteryStatusText(state,item)}</span>
        ${lotteryIsNew(item) ? '<span class="lp-new-badge" aria-label="新着：初回登録から24時間以内">NEW</span>' : ''}
        <span class="lp-tag">${escape(lotteryCategoryText(genre))}</span>
        <span class="lp-tag">${escape(lotterySite(item))}</span>
        ${kind ? `<span class="lp-tag">${kind}</span>` : ''}
        ${window.TorecaStoreUI?.cardBadge?.(stores)||''}
      </div>
      <h3 class="lp-full-title">${escape(label)}</h3>
      ${item.catalog_product_id
        ? `<p class="lp-sub lp-card-product">📦 商品：${escape(item.product_name)}</p>`
        : item.product_name
          ? `<p class="lp-sub">商品名：${escape(item.product_name)}</p>`
          : item.catalog_product_ambiguous ? '<p class="lp-sub">商品名：要確認</p>' : ''}
      ${lineApplication?'<p class="lp-store-muted"><a href="'+escape(item.url)+'" target="_blank" rel="noopener noreferrer">店舗の公式告知 ↗</a></p>':''}
      ${external&&!centerNotice?(lotteryGoogleFormSourceHtml(item)||'<p class="lp-store-muted">Discord共有URLです。抽選ページかどうか、応募期間や店舗・当落条件を確認してください。未確認の項目は推測しません。</p>'):''}
      ${item.app_lottery?(item.manual_registration_method==='in_store'
        ?'<p class="lp-store-muted lp-app-name">🏬 応募方式：<strong>店頭で直接応募</strong><span>（受付店舗・応募条件は店頭で確認）</span></p>'
        :'<p class="lp-store-muted lp-app-name">📱 アプリ名：<strong>'+escape(String(item.app_lottery_name||'未設定'))+'</strong><span>（アプリ内抽選・公式情報はアプリ内で確認）</span></p>'):''}
      ${item.app_lottery_details?'<p class="lp-store-muted">共有メモ：'+escape(item.app_lottery_details)+'</p>':''}
      ${state === 'unavailable' ? '<p class="lp-missing-notice">'+(item.app_lottery_hidden?'📁 この手動登録は一覧から非表示です。過去の応募履歴は保持しています。':'⚠ 公式ページが見つからない・削除済みとの手動確認記録があります。現在の公開状態は再確認してください。イベント履歴は保持しています。')+'</p>' : ''}
      ${urgent ? '<p class="lp-urgent-alert">⚠️ 応募締切まで24時間以内！</p>' : ''}
      <p class="lp-deadline ${urgent ? 'lp-urgent-deadline' : ''}">${escape(when)}${escape(countdown)}${start ? `<small>応募開始：${escape(start)}</small>` : ''}${lotteryCardScheduleHtml(item)}</p>
      ${list}
      ${chainReference}
      ${window.TorecaSalesReference?.render?.(item,stores,genre)||''}
      ${lotteryOnsiteHistoryAlertHtml(item, stores)}
      ${lotteryOnsiteSharedHtml(item.url)}
      ${officialNotice}
      ${lotteryTrackerActionsHtml(item, officialAction)}
      ${item.app_lottery&&isDeveloper()?'<div class="lp-external-dev-actions"><button type="button" data-lp-app-edit="'+escape(item.app_lottery_id)+'">🛠 管理者編集</button></div>':''}
      ${isDeveloper()&&!item.app_lottery? `<div class="lp-external-dev-actions"><button type="button" class="lp-card-edit-button" data-lp-card-edit="${escape(item.url)}">🛠 編集</button>${external?`<button type="button" data-lp-ext-edit="${escape(item.url)}">除外・復元管理</button>`:""}</div>`:''}
    </article>`;
  }

  // v21.54: Newest means the first URL registration time (not a repost).
  // Historical URLs without first_detected_at fall back to Discord post time.
  function lotteryFirstSeenTime(item) {
    const first = lotteryDate(item.first_detected_at);
    if (Number.isFinite(first)) return first;
    const posted = lotteryDate(item.discord_posted_at);
    return Number.isFinite(posted) ? posted : 0;
  }


  // JST calendar days based on first registration, never a Discord repost.
  function lotteryTokyoDay(time){
    if(!Number.isFinite(time))return '';
    return new Date(time+9*60*60*1000).toISOString().slice(0,10);
  }
  function lotterySummaryCounts(items,now=Date.now()){
    const today=lotteryTokyoDay(now),yesterday=lotteryTokyoDay(now-86400000);
    const counts={open:0,today:0,yesterday:0,pokemon:0,onepiece:0,unknown:0};
    for(const item of items){
      const genre=lotteryListGenre(item);
      const open=lotteryState(item,now)==='open';
      if(open){
        counts.open++;
        if(genre==='pokemon')counts.pokemon++;
        else if(genre==='onepiece')counts.onepiece++;
        else if(genre==='unknown')counts.unknown++;
        // Other classified games remain included in the overall open count.
      }
      const first=lotteryDate(item.first_detected_at);
      if(!Number.isFinite(first)||first>now)continue;
      const day=lotteryTokyoDay(first);
      if(day===today)counts.today++;
      else if(day===yesterday)counts.yesterday++;
    }
    return counts;
  }

  function lotterySortCards(cards, order = 'newest', now = Date.now()) {
    const priority = {open:0,upcoming:1,unknown:2,closed:3,unavailable:4};
    cards.sort((a,b) => {
      if (order === 'status') {
        // Keep the original status/deadline sort as an optional view.
        const sa=lotteryState(a,now), sb=lotteryState(b,now);
        if(sa!==sb) return priority[sa]-priority[sb];
        if(sa==='open'||sa==='upcoming'){
          const ea=lotteryDate(a.application_end_at,true), eb=lotteryDate(b.application_end_at,true);
          if(Number.isFinite(ea)&&Number.isFinite(eb)&&ea!==eb)return ea-eb;
        }
      }
      const newest=lotteryFirstSeenTime(b)-lotteryFirstSeenTime(a);
      if(newest)return newest;
      return String(a.url||'').localeCompare(String(b.url||''));
    });
    return cards;
  }

  function renderLottery() {
    if (!$('lpCards')) return;
    renderLotteryDiscordIntake();
    const now = Date.now();
    const query = productNorm($('lpQuery').value);
    const genre = $('lpGenre').value;
    const prefecture = $('lpPrefecture').value;
    const status = $('lpStatus').value;
    const type = $('lpType').value;
    const site = $('lpSite').value;
    const wishlistOnly = $('lpWishlistOnly').checked;
    const regionalItems = lotteryItems.filter(lotteryRegionAllowed);
    const visible = regionalItems.filter(item => {
      if(item.app_lottery_hidden||item.manual_card_hidden)return false;
      if(site==='app'&&!item.app_lottery)return false;
      if(site==='external'&&(isLivePocketEventUrl(item.url)||item.app_lottery))return false;
      if(site==='livepocket'&&!isLivePocketEventUrl(item.url))return false;
      if (genre !== 'all' && lotteryListGenre(item) !== genre) return false;
      if (prefecture === 'unknown' && lotteryPrefectures(item).length) return false;
      if (prefecture !== 'all' && prefecture !== 'unknown') {
        const areas=lotteryPrefectures(item);
        if(!areas.includes(prefecture)&&!areas.includes(LP_NATIONWIDE))return false;
      }
      if (status !== 'all' && lotteryState(item, now) !== status) return false;
      if (type !== 'all' && !(type === 'unknown' ? lotteryProductType(item) === 'unknown' : lotteryProductType(item).split('/').includes(type))) return false;
      if (wishlistOnly && !lotteryMatchedWishlist(item)) return false;
      if (query) {
        const aliases=item.catalog_product_id
          ? cloudProductAliases.filter(a=>a.product_id===item.catalog_product_id).map(a=>a.alias_name)
          : [];
        const text = [item.product_name,item.product_name_original,item.event_title_provisional ? '' : item.event_title,item.source_preview,item.store_name,
          ...aliases,...lotteryStoreEntries(item).map(s => s.name)]
          .filter(Boolean).join(' ');
        if (!productNorm(text).includes(query)) return false;
      }
      return true;
    });
    lotterySortCards(visible, $('lpSort').value, now);
    const publicItems=regionalItems.filter(x=>!x.app_lottery_hidden&&!x.manual_card_hidden);
    const count=lotterySummaryCounts(publicItems,now);
    // Always global totals, independent of active lottery filters.
    $('lpSummary').innerHTML = `
      <div class="lp-summary-cell lp-summary-open" title="開始・終了日時を確認済みの受付中">
        <strong>${count.open}</strong><small>受付中</small>
      </div>
      <div class="lp-summary-cell lp-summary-today" title="日本時間の今日0時以降に初回登録">
        <strong>${count.today}</strong><small>今日の新着</small>
      </div>
      <div class="lp-summary-cell lp-summary-yesterday" title="日本時間の昨日0時から24時までに初回登録">
        <strong>${count.yesterday}</strong><small>昨日の新着</small>
      </div>
      <div class="lp-summary-cell" title="現在受付中のポケモンカード抽選">
        <strong>${count.pokemon}</strong><small>ポケカ</small>
      </div>
      <div class="lp-summary-cell" title="現在受付中のワンピースカード抽選">
        <strong>${count.onepiece}</strong><small>ワンピース</small>
      </div>
      <div class="lp-summary-cell" title="現在受付中でジャンルが未分類の抽選">
        <strong>${count.unknown}</strong><small>未分類</small>
      </div>`;
    $('lpResultCount').textContent = `検索結果：${visible.length}件` +
      (visible.length > lotteryVisibleLimit ? `（${lotteryVisibleLimit}件まで表示中）` : '');
    $('lpCards').innerHTML = visible.length ? visible.slice(0,lotteryVisibleLimit)
      .map(x => lotteryCard(x, lotteryState(x,now))).join('') :
      '<p class="lp-empty">該当する抽選イベントがありません。ジャンルや応募状況を変更してみてください。</p>';
    const more = $('lpMore');
    more.hidden = visible.length <= lotteryVisibleLimit;
    more.textContent = `さらに${Math.min(LP_PAGE_SIZE,visible.length-lotteryVisibleLimit)}件表示`;
    renderLotteryTrackerSummary();
  }

  function initLottery() {
    ensureLotteryNewBadgeStyle();
    ensureLotteryTrackerUI();
    // The reminder center may only open a record belonging to this verified user.
    window.addEventListener('toreca:open-private-lottery', event => {
      const url=event?.detail?.event_url;
      if(!authUser||discordRoleAuthPending||typeof url!=='string'||
          !lotteryTrackRecords.has(url))return;
      switchTab('lotteryManage');
      lotteryTrackerOpenEditor(url);
    });
    window.addEventListener('toreca:notification-refresh-request',()=>{
      if(authUser&&!discordRoleAuthPending)refreshLotteryTrackerForAccount(true);
    });
    lpExtInitUI();
    lpCardInitUI();
    lpAppInitUI();
    $('lpOnsiteArchiveSearch')?.addEventListener('input',()=>{
      lotteryOnsiteArchiveLimit=40;renderLotteryOnsiteArchive();
    });
    $('lpOnsiteArchiveMore')?.addEventListener('click',()=>{
      lotteryOnsiteArchiveLimit+=40;renderLotteryOnsiteArchive();
    });
    $('lpOnsiteArchiveRefresh')?.addEventListener('click',()=>refreshLotteryOnsiteArchive(true));
    renderLotteryOnsiteArchive();
    $('lotteryView').addEventListener('click',event=>{
      const button=event.target.closest('button[data-lp-onsite-history]');
      if(!button||!event.currentTarget.contains(button))return;
      const archive=$('lpOnsiteArchive'),input=$('lpOnsiteArchiveSearch');
      if(!archive||!input)return;
      const search=button.dataset.lpOnsiteHistory||'';
      input.value=search;
      lotteryOnsiteArchiveLimit=40;
      archive.open=true;
      renderLotteryOnsiteArchive();
      // This user action opens the matching evidence, while normal
      // browsing continues to start with collapsed store groups.
      const groups=$('lpOnsiteArchiveList')?.querySelectorAll(
        'details.lp-onsite-archive-group')||[];
      for(const group of groups)group.open=true;
      try{archive.scrollIntoView({behavior:'smooth',block:'start'});}catch(_){}
    });
    $('lotteryView').addEventListener('click', lotteryTrackerHandleClick);
    $('lotteryView').addEventListener('click', event=>{
      const button=event.target.closest('button[data-lp-results-show]');
      if(!button)return;
      switchTab('lotteryResults');
      const item=lotteryItems.find(x=>x.url===button.dataset.lpResultsShow);
      $('lpResultsSearch').value=item?lotteryCardHeading(item):'';
      $('lpResultsFilter').value='all';
      lpResultsRender();
    });
    // v21.29: The personal-management list lives in a separate view now.
    // Its '管理' buttons need their own delegated click listener.
    $('lotteryManageView').addEventListener('click', lotteryTrackerHandleClick);
    $('lotteryView').addEventListener('click', lotteryOnsiteHandleClick);
    // 初期表示はジャンル全件・日時確認済みの受付中のみ。
    $('lpGenre').value = 'all';
    $('lpStatus').value = 'open';
    $('lpSort').value = 'newest';
    $('lpSite').value = 'all';
    for (const id of ['lpQuery','lpGenre','lpPrefecture','lpStatus','lpType','lpSort','lpSite','lpWishlistOnly']) {
      $(id).addEventListener(id === 'lpQuery' ? 'input' : 'change', () => {
        lotteryVisibleLimit = LP_PAGE_SIZE;
        renderLottery();
      });
    }
    $('lpRefresh').addEventListener('click',() => {loadLotteryEvents(true);void lpDiscordIntakeRefresh();window.TorecaSalesReference?.refresh?.(true);window.TorecaStoreMaps?.refresh?.(true);});
    $('lpMore').addEventListener('click',() => {lotteryVisibleLimit += LP_PAGE_SIZE;renderLottery();});
    $('lpClearFilters').addEventListener('click',() => {
      $('lpQuery').value = '';
      $('lpGenre').value = 'all';
      $('lpPrefecture').value = 'all';
      $('lpStatus').value = 'open';
      $('lpType').value = 'all';
      $('lpSort').value = 'newest';
      $('lpSite').value = 'all';
      $('lpWishlistOnly').checked = false;
      lotteryVisibleLimit = LP_PAGE_SIZE;
      renderLottery();
    });
    fillLotteryProductSuggestions();
    updateLotteryWishlistControl();
    lotteryTimer = setInterval(() => {
      if (document.visibilityState === 'visible' && $('lotteryView').classList.contains('active')) {
        loadLotteryEvents();
      }
    }, LP_REFRESH_MS);
    lotteryCountdownTimer = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      // Only poll anonymous outcome totals while this account still has
      // undecided applications. This is NOT a Discord role recheck.
      if(authUser&&!discordRoleAuthPending&&
         [...lotteryTrackRecords.values()].some(r=>
           r.status==='applied'&&r.application_count>0)) {
        lpResultsRefresh();
      }
      if ($('lotteryView').classList.contains('active')) {
        renderLottery();
        void checkLotteryPublicUpdate();
        void lpDiscordIntakeRefresh();
      }
      if ($('lotteryManageView').classList.contains('active')) renderLotteryTrackerSummary();
      if ($('lotteryResultsView')?.classList.contains('active')) lpResultsRefresh();
      if ($('lotteryView').classList.contains('active') ||
          $('lotteryManageView').classList.contains('active')) {
        lpCloudRefresh();
      }
      if ($('lotteryView').classList.contains('active') ||
          $('lotteryManageView').classList.contains('active') ||
          (isDeveloper() && $('devView').classList.contains('active'))) {
        // Other users pick up saved event corrections without reloading the app.
        lpCloudRefresh();
        lpLocationRefresh();
        lpExtRefresh();
        lpAppRefresh();
      }
      if($('appLotteryView')?.classList.contains('active')){
        lpAppRefresh();
        lpAppRender();
      }
    }, 60000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      // Resume checks the saved private dates, without rechecking Discord roles.
      if(authUser&&!discordRoleAuthPending) {
        refreshLotteryTrackerForAccount();
        if([...lotteryTrackRecords.values()].some(r=>
           r.status==='applied'&&r.application_count>0)) lpResultsRefresh();
      }
      if ($('lotteryView').classList.contains('active')) {
        void checkLotteryPublicUpdate();
        void lpDiscordIntakeRefresh();
        lpLocationRefresh(true);
      }
      if ($('lotteryManageView').classList.contains('active')) renderLotteryTrackerSummary();
      if ($('appLotteryView')?.classList.contains('active')) lpAppRefresh(true);
      if ($('lotteryResultsView')?.classList.contains('active')) lpResultsRefresh(true);
      if ($('lotteryView').classList.contains('active')) refreshLotteryOnsiteArchive(true);
    });
  }



  // v21.70: User-submitted in-app lotteries. Public event facts are shared,
  // but application results and pickup notes stay in the existing private RLS tables.
  const LP_APP_TABLE='lottery_app_events';
  const LP_APP_URL_PREFIX='https://ttttt-9554.github.io/pokeca-map/?app_lottery=';
  const LP_APP_SELECT='id,created_by,registration_method,app_name,event_title,product_name,store_name,prefecture,stores,review_category,product_type,application_start_at,application_end_at,source_url,details,is_hidden,created_at,updated_at,'+
    LOTTERY_SHARED_SCHEDULE_FIELDS.join(',');
  let lpAppRows=new Map(),lpAppReady=false,lpAppError='',lpAppFetch=null,lpAppLastFetch=0;
  let lpAppSeq=0,lpAppUser='',lpAppBusy=false,lpAppEditing='';
  function lpAppUrl(id){
    return LP_APP_URL_PREFIX+String(id||'');
  }
  function lpAppEventId(url){
    if(typeof url!=='string'||!url.startsWith(LP_APP_URL_PREFIX))return '';
    const id=url.slice(LP_APP_URL_PREFIX.length);
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)?id:'';
  }

  // v21.166: Per-store locations with backwards compatibility for old rows.
  function lpAppStoredStores(row){
    const raw=Array.isArray(row?.stores)?row.stores:[];
    const stores=raw.filter(x=>x&&typeof x.name==='string'&&x.name.trim())
      .slice(0,100).map(x=>({
        name:String(x.name).trim(),prefecture:String(x.prefecture||'').trim()
      }));
    if(stores.length)return globalThis.window?.TorecaStoreAliases?.canonicalizeStores?.(stores)||stores;
    const previous=String(row?.store_name||'').trim();
    const legacy=previous?[{name:previous,prefecture:String(row?.prefecture||'').trim()}]:[];
    return globalThis.window?.TorecaStoreAliases?.canonicalizeStores?.(legacy)||legacy;
  }
  function lpAppExtraStoreRows(){
    return [...($('lpAppExtraStores')?.querySelectorAll('[data-lp-app-extra-store]')||[])];
  }
  function lpAppStoreDraft(){
    const form=$('lpAppForm');
    if(!form)return [];
    const val=name=>String(form.elements.namedItem(name)?.value||'').trim();
    return [
      {name:val('store_name'),prefecture:val('prefecture')},
      ...lpAppExtraStoreRows().map(el=>({
        name:String(el.querySelector('[data-lp-app-store-name]')?.value||'').trim(),
        prefecture:String(el.querySelector('[data-lp-app-store-prefecture]')?.value||'').trim()
      }))
    ];
  }
  function lpAppUpdateStoreCount(){
    const rows=lpAppExtraStoreRows(),total=1+rows.length;
    const counter=$('lpAppStoreCount'),button=$('lpAppAddStore');
    if(counter)counter.textContent='入力欄 '+total+' / 100件';
    if(button)button.disabled=total>=100;
    rows.forEach((row,i)=>{
      const label=row.querySelector('[data-lp-app-store-number]');
      if(label)label.textContent='店舗 '+(i+2);
    });
  }
  function lpAppAppendStore(record={name:'',prefecture:''}){
    const root=$('lpAppExtraStores');
    if(!root||lpAppExtraStoreRows().length>=99)return false;
    const name=String(record?.name||'').trim();
    const region=String(record?.prefecture||'').trim();
    const options='<option value="">未確認・指定なし</option>'+
      LP_MANUAL_AREAS.map(pref=>
        '<option value="'+escape(pref)+'"'+(pref===region?' selected':'')+'>'+
        escape(pref)+'</option>').join('');
    root.insertAdjacentHTML('beforeend',
      '<div class="lp-app-store-row lp-app-extra-store" data-lp-app-extra-store>'+
        '<div class="lp-app-store-head"><strong data-lp-app-store-number>店舗</strong>'+
          '<button type="button" data-lp-app-remove-store aria-label="この店舗を削除">削除</button></div>'+
        '<label>店舗名<input type="text" name="extra_store_name" data-lp-app-store-name'+
          ' required maxlength="200" autocomplete="off" value="'+escape(name)+'"'+
          ' placeholder="例：インターパーク店"></label>'+
        '<label>都道府県<select name="extra_store_prefecture" data-lp-app-store-prefecture>'+
          options+'</select></label>'+
      '</div>');
    lpAppUpdateStoreCount();
    lpAppSyncMethod();
    return true;
  }


  // Apply a built-in store directory on the manual-registration form.
  // Existing named stores are preserved, normalized duplicates are omitted,
  // and the draft remains unsaved until the user submits the form.
  function lpAppApplyStorePreset(){
    if(lpAppBusy)return;
    const chosen=$('lpAppStorePreset')?.value||'';
    const builtin=LP_BUILTIN_STORE_PRESETS[chosen];
    const preset=builtin?lotteryCanonicalStores(builtin.rows):[];
    if(!builtin||!Array.isArray(preset)||!preset.length){
      lpAppFormMessage('店舗チェーンを選択してください。');
      return;
    }
    const original=lpAppStoreDraft();
    // Preserve entered stores. Blank fields and chain-only placeholders are
    // replaced by the chosen directory, never saved as participating shops.
    const retained=original.filter(store=>store.name&&!(
      chosen==='yellow-submarine'&&lpIsBareYellowChain(store.name)&&!store.prefecture
    )&&!(
      chosen==='geo-tochigi'&&lpIsBareGeoTochigiChain(store.name,store.prefecture)
    )&&!(
      chosen==='tsutaya-tochigi'&&lpIsBareTsutayaTochigiChain(store.name,store.prefecture)
    ));
    const seen=new Set(retained.map(lpPresetStoreKey));
    const additions=preset.filter(store=>{
      if(!store||!store.name)return false;
      const key=lpPresetStoreKey(store);
      if(seen.has(key))return false;
      seen.add(key);
      return true;
    });
    if(!additions.length){
      lpAppFormMessage('選択したチェーンの店舗はすでに登録欄にあります。');
      return;
    }
    const combined=retained.concat(additions);
    if(combined.length>100){
      lpAppFormMessage('⚠ 最大100店舗を超えるため追加できません。');
      return;
    }
    if(!confirm('公式の抽選案内で対象店舗を確認しましたか？\n'+
      builtin.label+'の候補'+preset.length+'店舗のうち、未登録'+additions.length+
      '店舗を追加します。実際の対象外店舗は保存前に削除してください。'+
      'すでに入力した店舗は残し、空欄とチェーン名だけの仮登録は置き換えます。'))return;
    const form=$('lpAppForm');
    const first=combined[0];
    form.elements.namedItem('store_name').value=first.name;
    form.elements.namedItem('prefecture').value=first.prefecture||'';
    $('lpAppExtraStores').replaceChildren();
    for(const store of combined.slice(1))lpAppAppendStore(store);
    lpAppUpdateStoreCount();
    lpAppSyncMethod();
    lpAppFormMessage('✅ '+builtin.label+'から'+additions.length+
      '店舗を追加しました。確認・調整後「共有一覧に保存」で確定してください。');
  }

  function lpAppItem(row){
    const method=row.registration_method==='in_store'?'in_store':'app';
    const stores=lpAppStoredStores(row);
    return {
      url:lpAppUrl(row.id),app_lottery:true,app_lottery_id:row.id,
      manual_registration_method:method,
      app_lottery_owner:row.created_by,app_lottery_hidden:row.is_hidden===true,
      app_lottery_name:row.app_name,app_lottery_details:row.details||'',
      app_lottery_source_url:safeLotteryUrl(row.source_url)?row.source_url:'',
      source_site:(method==='in_store' ? (stores[0]?.name||row.store_name||row.app_name)+'（店頭応募）' : row.app_name+'（アプリ抽選）'),event_title:row.event_title,
      official_event_title:row.event_title,event_title_provisional:false,
      product_name:row.product_name||'',stores,
      store_name:stores[0]?.name||row.store_name||'',
      prefecture:stores[0]?.prefecture||row.prefecture||'',review_category:row.review_category||'unknown',
      manual_card_genre:true,pokemon_map_type:row.product_type||'unknown',
      application_start_at:row.application_start_at||null,
      application_end_at:row.application_end_at||null,
      ...Object.fromEntries(LOTTERY_SHARED_SCHEDULE_FIELDS.map(field=>[field,row[field]])),
      first_detected_at:row.created_at,created_at:row.created_at
    };
  }
  let lpAppDeepLinkId='';
  function lpAppCanEdit(item){
    return !!authUser&&(isDeveloper()||item?.app_lottery_owner===authUser.id);
  }
  function lpAppMergedItems(){
    return [...lpAppRows.values()].map(lpAppItem);
  }
  function lpAppMerge(){
    lotteryBaseItems=[
      ...lotteryBaseItems.filter(x=>!x?.app_lottery),
      ...lpAppMergedItems()
    ];
    lpCloudApply();
    lpAppRender();
    if(lpAppDeepLinkId){
      const linked=lpAppRows.get(lpAppDeepLinkId);
      if(linked&&!linked.is_hidden){
        lpAppViewInLottery(lpAppDeepLinkId);
        lpAppDeepLinkId='';
      }
    }
  }
  async function lpAppRefresh(force=false){
    if(!supabaseClient){
      lpAppError='共有データベースへの接続待ちです';
      lpAppRender();
      return false;
    }
    const user=authUser?.id||'';
    if(user!==lpAppUser){
      lpAppUser=user;lpAppRows=new Map();lpAppReady=false;
      lpAppLastFetch=0;lpAppSeq++;lpAppFetch=null;
      lpAppMerge();
    }
    if(!force&&lpAppReady&&Date.now()-lpAppLastFetch<45000)return true;
    if(lpAppFetch)return lpAppFetch;
    const seq=++lpAppSeq;
    const task=(async()=>{
      try{
        const {data,error}=await supabaseClient.from(LP_APP_TABLE)
          .select(LP_APP_SELECT).order('created_at',{ascending:false}).limit(3000);
        if(error)throw error;
        if(seq!==lpAppSeq)return false;
        lpAppRows=new Map((data||[]).filter(x=>
          /^[0-9a-f-]{36}$/i.test(x.id||'')).map(x=>[x.id,x]));
        lpAppError='';lpAppReady=true;lpAppLastFetch=Date.now();
        lpAppMerge();
        return true;
      }catch(error){
        if(seq!==lpAppSeq)return false;
        lpAppError=String(error?.message||error);
        console.warn('手動抽選の共有情報を取得できません:',error);
        lpAppRender();
        return false;
      }finally{
        if(lpAppFetch===task)lpAppFetch=null;
      }
    })();
    lpAppFetch=task;
    return task;
  }
  // v21.71: This tab is ONLY a registration/editing workspace.
  // Public lottery cards and personal application actions stay in the Lottery tab.
  function lpAppRender(){
    const root=$('lpAppList'),status=$('lpAppStatus'),archived=$('lpAppArchived');
    if(!root||!status||!archived)return;
    const uid=authUser?.id||'';
    const mine=[...lpAppRows.values()].filter(row=>uid&&row.created_by===uid)
      .map(lpAppItem);
    const published=mine.filter(item=>!item.app_lottery_hidden);
    const hidden=mine.filter(item=>item.app_lottery_hidden);
    const q=productNorm($('lpAppSearch')?.value||'');
    const mode=$('lpAppFilter')?.value||'all';
    const matches=item=>!q||productNorm([
      item.app_lottery_name,item.event_title,item.product_name,
      item.store_name,item.prefecture,item.app_lottery_details,
      ...lotteryStoreEntries(item).map(store=>store.name+' '+store.prefecture)
    ].filter(Boolean).join(' ')).includes(q);
    const shownPublished=(mode==='hidden'?[]:published.filter(matches))
      .sort((a,b)=>lotteryFirstSeenTime(b)-lotteryFirstSeenTime(a));
    const shownHidden=(mode==='active'?[]:hidden.filter(matches))
      .sort((a,b)=>lotteryFirstSeenTime(b)-lotteryFirstSeenTime(a));
    const matched=shownPublished.length+shownHidden.length;
    $('lpAppAccountHint').textContent=uid
      ? 'この画面では自分の登録だけを編集できます。抽選カード・応募・当選・落選は「🎟️ 抽選」「✅ 抽選管理」で扱います。'
      : '登録・再編集にはDiscordログインが必要です。画面上部の「ログイン」ボタンからログインしてください。抽選カードは「🎟️ 抽選」で閲覧できます。';
    status.textContent=(lpAppError?'⚠ '+lpAppError+' ／ ':'')+
      (uid?'自分の登録 '+mine.length+'件 ／ 公開中 '+published.length+
        '件 ／ 非表示 '+hidden.length+'件 ／ 検索結果 '+matched+'件':
        '自分の登録を見るにはDiscordログインしてください。');
    function editorRow(item,isArchived){
      const id=escape(item.app_lottery_id);
      const info=[item.manual_registration_method==='in_store'?'🏬 店頭応募':'📱 アプリ抽選',
        item.manual_registration_method==='in_store'?'':item.app_lottery_name,
        item.product_name,item.store_name,item.prefecture,
        item.stores?.length>1?'対象店舗 '+item.stores.length+'件':'']
        .filter(Boolean).join(' ／ ');
      const deadline=lotteryJapaneseDate(item.application_end_at)||'未確認';
      return '<div class="lp-app-edit-row">'+
        '<div class="lp-app-edit-main">'+
          '<strong>'+escape(item.event_title)+'</strong>'+
          '<p class="lp-app-edit-meta">'+escape(info)+'</p>'+
          '<p class="lp-app-edit-deadline">応募締切：'+escape(deadline)+'</p>'+
          '<span class="lp-app-state'+(isArchived?' is-hidden':'')+'">'+
            (isArchived?'非表示':'公開中')+'</span>'+
        '</div><div class="lp-app-edit-actions">'+
          '<button type="button" data-lp-app-edit="'+id+'">'+
            (isArchived?'編集・再公開':'登録内容を編集')+'</button>'+
          (isArchived?'':'<button type="button" data-lp-app-view="'+id+
            '">抽選タブで見る ↗</button>')+
        '</div></div>';
    }
    root.innerHTML=!uid
      ? '<p class="lp-empty">Discordでログインすると、自分が手動登録した抽選をここから編集できます。</p>'
      : shownPublished.length
        ?shownPublished.slice(0,100).map(item=>editorRow(item,false)).join('')+
          (shownPublished.length>100?'<p class="hint">公開中の登録は100件まで表示しています。検索で絞り込んでください。</p>':'')
        :'<p class="lp-empty">'+(mode==='hidden'
          ?'非表示の登録は下の折りたたみ一覧から編集できます。'
          :mine.length?'公開中の登録はありません。検索条件を変えるか、非表示の一覧を確認してください。'
          :'自分の手動抽選登録はまだありません。「抽選を手動登録」から追加できます。')+'</p>';
    const wasOpen=archived.open;
    archived.hidden=!shownHidden.length;
    archived.innerHTML='<summary>📁 自分の非表示登録（'+shownHidden.length+'件）</summary>'+
      '<div class="lp-app-archived-list">'+
      shownHidden.slice(0,100).map(item=>editorRow(item,true)).join('')+
      (shownHidden.length>100?'<p class="hint">最初の100件を表示中です。検索で絞り込んでください。</p>':'')+
      '</div>';
    archived.open=mode==='hidden'||wasOpen;
  }


  // v21.119: Store current input states to protect edits from accidental closing.
  let lpAppInitialSnapshot=null;
  function lpAppFormSnapshot(){
    const form=$('lpAppForm');
    if(!form)return '';
    return JSON.stringify([...form.querySelectorAll('input,select,textarea')]
      .filter(el=>!!el.name)
      .map(el=>[el.name,
        el.type==='checkbox'||el.type==='radio'?el.checked:el.value]));
  }
  function lpAppRequestClose(){
    const dialog=$('lpAppDialog');
    if(!dialog?.open||lpAppBusy)return false;
    if(lpAppInitialSnapshot!==null && lpAppFormSnapshot()!==lpAppInitialSnapshot &&
      !confirm('保存していない変更があります。保存せずに閉じますか？'))return false;
    lpAppCloseEditor();
    return true;
  }

  // v21.73: New registration and editing share one always-modal form.
  // Keep the form in the dialog at all times; never render it under the new button.
  function lpAppRestoreForm(){
    const section=$('lpAppFormFold'),dialog=$('lpAppDialog');
    if(section)section.hidden=true;
    if(dialog?.open)dialog.close();
  }
  function lpAppCloseEditor(force=false){
    if(lpAppBusy&&force!==true)return;
    lpAppEditing='';
    lpAppInitialSnapshot=null;
    const form=$('lpAppForm');
    if(form)form.reset();
    $('lpAppExtraStores')?.replaceChildren();
    lpAppUpdateStoreCount();
    lpAppFormMessage('');
    lpAppRestoreForm();
  }
  function lpAppShowEditor(){
    const section=$('lpAppFormFold'),dialog=$('lpAppDialog');
    if(!section||!dialog||typeof dialog.showModal!=='function')return false;
    section.hidden=false;
    // Open above the page scroll in both registration and edit modes.
    if(!dialog.open)dialog.showModal();
    const heading=$('lpAppFormHeading');
    // Focusing the heading does not trigger the iPhone software keyboard.
    try{heading?.focus({preventScroll:true});}catch(_){heading?.focus();}
    section.scrollTop=0;
    return true;
  }
  function lpAppFormMessage(message){
    const target=$('lpAppFormStatus');
    if(target)target.textContent=message;
  }
  async function lpAppPrepare(id=''){
    if(lpAppBusy)return;
    if(!authUser||!supabaseClient){
      alert('手動抽選登録にはDiscordログインが必要です。画面上部の「ログイン」ボタンからログインしてください。');
      switchTab('group');return;
    }
    const user=authUser.id;
    if(!lpAppReady){
      $('lpAppStatus').textContent='🔄 手動抽選の登録先を確認しています…';
      const ok=await lpAppRefresh(true);
      if(!ok||authUser?.id!==user){
        $('lpAppStatus').textContent='⚠ 登録先へ接続できません：'+lpAppError;
        return;
      }
    }
    const row=id?lpAppRows.get(id):null;
    if(id&&(!row||!lpAppCanEdit(lpAppItem(row))))return;
    // Editors opened from the main lottery list must switch to the visible form.
    if(!$('appLotteryView').classList.contains('active'))switchTab('appLottery');
    lpAppEditing=row?.id||'';
    const form=$('lpAppForm');
    form.reset();
    if($('lpAppStorePreset'))$('lpAppStorePreset').value='';
    $('lpAppExtraStores')?.replaceChildren();
    const set=(name,value)=>{
      const el=form.elements.namedItem(name);
      if(el)el.value=value||'';
    };
    if(row){
      set('registration_method',row.registration_method==='in_store'?'in_store':'app');
      for(const field of ['app_name','event_title','product_name',
        'review_category','product_type','source_url','details'])set(field,row[field]);
      const stores=lpAppStoredStores(row);
      set('store_name',stores[0]?.name||row.store_name);
      set('prefecture',stores[0]?.prefecture||row.prefecture);
      for(const store of stores.slice(1))lpAppAppendStore(store);
      set('application_start_at',lpExtDateInput(row.application_start_at));
      set('application_end_at',lpExtDateInput(row.application_end_at));
      for(const field of LOTTERY_SHARED_SCHEDULE_FIELDS)set(field,lotterySharedScheduleValue(row,field));
    }else{
      set('registration_method','app');
      set('review_category','pokemon');set('product_type','unknown');
    }
    lpAppSyncMethod();
    normalizeCatalogProductInput(form);
    fillCatalogProductInputs();
    lpAppUpdateStoreCount();
    const toggle=$('lpAppToggle');
    toggle.hidden=!row;
    toggle.textContent=row?.is_hidden?'一覧へ再公開':'登録を非表示（履歴保持）';
    $('lpAppDelete').hidden=!row;
    $('lpAppFormHeading').textContent=row?'手動抽選登録を編集':'抽選を新しく手動登録';
    lpAppFormMessage('応募方式を選び、公式案内または店頭で確認した情報を入力してください。URLは任意です。');
    if(lpAppShowEditor())lpAppInitialSnapshot=lpAppFormSnapshot();
  }
  // Keep the app-specific field for existing entries; the same public table
  // also stores face-to-face lotteries without inventing an app name.
  function lpAppSyncMethod(){
    const form=$('lpAppForm');
    if(!form)return;
    const inStore=form.elements.namedItem('registration_method')?.value==='in_store';
    const appField=$('lpAppAppNameField'),appName=form.elements.namedItem('app_name');
    const storeName=form.elements.namedItem('store_name');
    const prefecture=form.elements.namedItem('prefecture');
    if(appField)appField.hidden=inStore;
    if(appName){appName.required=!inStore;appName.disabled=inStore;}
    if(storeName)storeName.required=inStore;
    if(prefecture)prefecture.required=inStore;
    for(const row of lpAppExtraStoreRows()){
      const name=row.querySelector('[data-lp-app-store-name]');
      const region=row.querySelector('[data-lp-app-store-prefecture]');
      if(name)name.required=true;
      if(region)region.required=inStore;
    }
    if($('lpAppStoreNameTitle'))$('lpAppStoreNameTitle').textContent=inStore?'応募店舗名（必須）':'店舗名（任意）';
    if($('lpAppPrefectureTitle'))$('lpAppPrefectureTitle').textContent=inStore?'応募店舗の地域（必須）':'対象地域（任意）';
    if($('lpAppMethodHint'))$('lpAppMethodHint').textContent=inStore
      ?'🏬 店頭で直接応募する抽選です。店舗ごとに店舗名と都道府県を登録してください。応募アカウント別の店舗選択もできます。'
      :'📱 公式アプリから応募する抽選です。対象店舗が複数ある場合は「＋ 店舗を追加」から入力してください。';
    const details=form.elements.namedItem('details');
    if(details)details.placeholder=inStore
      ?'例：店頭レジで応募用紙を記入、本人確認書類が必要、受付時間など'
      :'応募方法や対象店舗など、公式アプリで確認した内容';
  }

  function lpAppPayload(){
    const form=$('lpAppForm');
    normalizeCatalogProductInput(form);
    const val=name=>
      String(form.elements.namedItem(name)?.value||'').trim();
    const method=val('registration_method')||'app';
    if(!['app','in_store'].includes(method))throw Error('応募方式を選択してください。');
    const inStore=method==='in_store';
    const drafts=lpAppStoreDraft();
    if(drafts.length>100)throw Error('対象店舗は最大100件です。');
    const stores=[],seen=new Set();
    for(let i=0;i<drafts.length;i++){
      const {name,prefecture}=drafts[i];
      if(!name){
        // Legacy app registrations may specify a region without a store.
        if(i===0&&!inStore&&drafts.length===1)continue;
        throw Error('店舗 '+(i+1)+' の店舗名を入力してください。');
      }
      if(name.length<2||name.length>200)
        throw Error('店舗 '+(i+1)+' の店舗名は2〜200文字で入力してください。');
      if(prefecture&&!LP_MANUAL_AREAS.includes(prefecture))
        throw Error('店舗 '+(i+1)+' の都道府県を選択してください。');
      if(inStore&&!prefecture)
        throw Error('店頭応募の場合は店舗 '+(i+1)+' の都道府県を選択してください。');
      const canonical=globalThis.window?.TorecaStoreAliases?.resolve?.(name,prefecture)||
        {name,prefecture};
      const identity=canonical.name.normalize('NFKC').toLocaleLowerCase('ja-JP')
        .replace(/[\s　・･._－（）()【】「」-]+/g,'')+'|'+canonical.prefecture;
      if(seen.has(identity))
        throw Error('同じ店舗が重複しています。店舗名と都道府県を確認してください。');
      seen.add(identity);
      stores.push({name:canonical.name,prefecture:canonical.prefecture});
    }
    if(inStore&&!stores.length)
      throw Error('店頭応募の場合は応募店舗名と都道府県を入力してください。');
    const first=stores[0];
    const payload={
      registration_method:method,
      app_name:inStore?first.name.slice(0,100):val('app_name'),event_title:val('event_title'),
      product_name:catalogProductCanonicalName(val('product_name'),val('review_category'))||null,stores,
      store_name:first?.name||null,
      prefecture:first?(first.prefecture||null):(val('prefecture')||null),
      review_category:val('review_category')||'unknown',
      product_type:val('product_type')||'unknown',
      application_start_at:lpExtDateSave(val('application_start_at')),
      application_end_at:lpExtDateSave(val('application_end_at')),
      ...lotterySharedSchedulePayload(form),
      source_url:val('source_url')||null,details:val('details')||null
    };
    if(payload.app_name.length<2||payload.app_name.length>100 ||
       payload.event_title.length<2||payload.event_title.length>200)
      throw Error((inStore?'店舗名':'アプリ名')+'・抽選名は2文字以上で入力してください。');
    if(payload.product_name?.length>200||payload.store_name?.length>200||
       payload.details?.length>600)throw Error('文字数制限を確認してください。');
    if(payload.prefecture&&!LP_MANUAL_AREAS.includes(payload.prefecture))
      throw Error('都道府県を選択してください。');
    if(!['unknown','pokemon','onepiece','yugioh'].includes(payload.review_category)||
       !['unknown','pack','deck','pack/deck'].includes(payload.product_type))
      throw Error('ジャンルまたは商品区分を確認してください。');
    if(payload.source_url&&!safeLotteryUrl(payload.source_url))
      throw Error('参考URLは有効なhttp/httpsのリンクを入力してください。Xのリンクは登録できません。');
    if(payload.application_start_at&&payload.application_end_at&&
       Date.parse(payload.application_start_at)>Date.parse(payload.application_end_at))
      throw Error('応募開始日は締切より前にしてください。');
    return payload;
  }
  async function lpAppSubmit(event){
    event.preventDefault();
    if(lpAppBusy||!authUser||!supabaseClient||!lpAppReady)return;
    let payload;
    try{
      payload=lpAppPayload();
      if(!lpAppEditing){
        const same=[...lpAppRows.values()].find(row=>!row.is_hidden&&
          (row.registration_method||'app')===payload.registration_method&&
          productNorm(row.app_name)===productNorm(payload.app_name)&&
          productNorm(row.event_title)===productNorm(payload.event_title)&&
          productNorm(row.store_name||'')===productNorm(payload.store_name||'')&&
          JSON.stringify(lpAppStoredStores(row))===JSON.stringify(payload.stores)&&
          (payload.stores.length||String(row.prefecture||'')===String(payload.prefecture||''))&&
          lpExtDateInput(row.application_end_at)===lpExtDateInput(payload.application_end_at));
        if(same)throw Error('同じ応募方式・抽選名・店舗・締切の登録があります。既存のカードを確認してください。');
      }
    }catch(error){lpAppFormMessage('⚠ '+(error.message||error));return;}
    const user=authUser.id,id=lpAppEditing;
    lpAppBusy=true;
    const buttons=[...$('lpAppForm').querySelectorAll('button')];
    buttons.forEach(b=>b.disabled=true);
    lpAppFormMessage('🔄 全ユーザーの共有一覧へ保存しています…');
    try{
      const query=id?supabaseClient.from(LP_APP_TABLE).update(payload).eq('id',id):
        supabaseClient.from(LP_APP_TABLE).insert({...payload,created_by:user});
      const {data,error}=await query.select(LP_APP_SELECT).single();
      if(error)throw error;
      if(!data?.id||authUser?.id!==user||(id&&data.id!==id))
        throw Error('保存結果を確認できませんでした。');
      lpAppRows.set(data.id,data);
      lpAppMerge();
      if(!await lpAppRefresh(true))throw Error('保存後の再取得に失敗しました：'+lpAppError);
      lpAppCloseEditor(true);
      void loadCloudData();
      $('lpAppStatus').textContent='✅ 登録内容を保存し、共有一覧へ反映しました。';
    }catch(error){
      lpAppFormMessage('⚠ 保存・確認に失敗しました：'+String(error?.message||error));
    }finally{
      lpAppBusy=false;buttons.forEach(b=>b.disabled=false);
    }
  }
  async function lpAppToggleVisibility(){
    const row=lpAppRows.get(lpAppEditing);
    if(!row||lpAppBusy||!authUser||!lpAppCanEdit(lpAppItem(row)))return;
    const hide=!row.is_hidden;
    if(hide&&!confirm('この登録を共有一覧から非表示にしますか？ 応募履歴は残り、あとで再公開できます。'))return;
    lpAppBusy=true;
    const button=$('lpAppToggle'),oldText=button.textContent;
    button.disabled=true;button.textContent='変更中…';
    lpAppFormMessage('🔄 公開状態を保存しています…');
    try{
      const {data,error}=await supabaseClient.from(LP_APP_TABLE)
        .update({is_hidden:hide}).eq('id',row.id).select(LP_APP_SELECT).single();
      if(error)throw error;
      if(data?.id!==row.id||data.is_hidden!==hide)throw Error('公開状態の保存を確認できませんでした。');
      lpAppRows.set(row.id,data);lpAppMerge();
      if(!await lpAppRefresh(true))throw Error('再取得に失敗しました：'+lpAppError);
      lpAppCloseEditor(true);
      $('lpAppStatus').textContent=hide
        ?'✅ 非表示にしました。応募履歴は保持しています。'
        :'✅ 共有一覧へ再公開しました。';
    }catch(error){
      lpAppFormMessage('⚠ 公開状態を変更できません：'+String(error?.message||error));
    }finally{
      lpAppBusy=false;button.disabled=false;button.textContent=oldText;
    }
  }
  async function lpAppDelete(){
    const row=lpAppRows.get(lpAppEditing);
    if(!row||lpAppBusy||!authUser||!supabaseClient||
       !lpAppCanEdit(lpAppItem(row)))return;
    const label=(row.app_name||'アプリ抽選')+' ／ '+(row.event_title||'登録');
    if(!window.confirm('「'+label+'」を共有登録から完全に削除しますか？\n\n元に戻せません。すべての利用者の抽選一覧から消えます。\n個人の応募・当選記録と編集履歴は削除しません。'))return;
    const uid=authUser.id,button=$('lpAppDelete');
    lpAppBusy=true;
    const buttons=[...$('lpAppForm').querySelectorAll('button')];
    buttons.forEach(b=>b.disabled=true);
    button.textContent='削除中…';
    lpAppFormMessage('🔄 登録情報を削除しています…');
    try{
      const {data,error}=await supabaseClient.from(LP_APP_TABLE)
        .delete().eq('id',row.id).select('id');
      if(error)throw error;
      if(authUser?.id!==uid)throw Error('ログイン状態が変更されました');
      if(!Array.isArray(data)||!data.some(x=>x.id===row.id))
        throw Error('削除結果が確認できませんでした');
      lpAppRows.delete(row.id);
      lpAppMerge();
      if(!await lpAppRefresh(true))throw Error('削除後の再取得に失敗しました：'+lpAppError);
      // Private application records are never removed.
      lpAppCloseEditor(true);
      $('lpAppStatus').textContent='✅ 登録を削除しました。個人の応募履歴は保持しています。';
    }catch(error){
      lpAppFormMessage('⚠ 削除を確認できませんでした：'+String(error?.message||error));
    }finally{
      lpAppBusy=false;
      buttons.forEach(b=>b.disabled=false);
      button.textContent='🗑 登録を削除';
    }
  }

  function lpAppViewInLottery(id){
    const row=lpAppRows.get(id);
    if(!row||row.is_hidden)return;
    // Discord notifications must open this publicly visible lottery card,
    // not the registration/editor tab. No login is needed just to view.
    // Show this app's card even if the Lottery tab was previously filtered to
    // LivePocket, a prefecture, a different genre or "受付中".
    $('lpQuery').value=row.event_title||'';
    $('lpSite').value='app';
    $('lpStatus').value='all';
    $('lpGenre').value='all';
    $('lpType').value='all';
    $('lpPrefecture').value='all';
    $('lpWishlistOnly').checked=false;
    $('lpSort').value='newest';
    lotteryVisibleLimit=LP_PAGE_SIZE;
    switchTab('lottery');
    renderLottery();
    const card=[...$('lpCards').querySelectorAll('article[data-lp-event-url]')]
      .find(el=>el.dataset.lpEventUrl===lpAppUrl(id));
    try{card?.scrollIntoView({block:'start',behavior:'smooth'});}catch(_){}
  }

  function lpAppInitUI(){
    const form=$('lpAppForm');
    if(!form)return;
    $('lpAppPrefecture').innerHTML='<option value="">未確認・指定なし</option>'+
      LP_MANUAL_AREAS.map(x=>'<option value="'+escape(x)+'">'+escape(x)+'</option>').join('');
    $('lpAppMethod').addEventListener('change',lpAppSyncMethod);
    form.elements.namedItem('review_category')?.addEventListener('change',fillCatalogProductInputs);
    form.elements.namedItem('product_name')?.addEventListener('change',()=>normalizeCatalogProductInput(form));
    if($('lpAppStorePreset'))
      $('lpAppStorePreset').innerHTML='<option value="">チェーンを選択</option>'+
        lpBuiltinStorePresetOptions();
    $('lpAppApplyStorePreset')?.addEventListener('click',lpAppApplyStorePreset);
    $('lpAppAddStore')?.addEventListener('click',()=>{
      if(!lpAppBusy&&lpAppAppendStore())
        lpAppExtraStoreRows().at(-1)?.querySelector('[data-lp-app-store-name]')?.focus();
    });
    $('lpAppExtraStores')?.addEventListener('click',event=>{
      const remove=event.target.closest('button[data-lp-app-remove-store]');
      if(remove&&!lpAppBusy){
        remove.closest('[data-lp-app-extra-store]')?.remove();
        lpAppUpdateStoreCount();
      }
    });
    lpAppSyncMethod();
    lpAppUpdateStoreCount();
    $('lpAppNew').addEventListener('click',()=>lpAppPrepare());
    $('lpAppSearch').addEventListener('input',lpAppRender);
    $('lpAppFilter').addEventListener('change',lpAppRender);
    $('lpAppReload').addEventListener('click',()=>lpAppRefresh(true));
    $('lpAppCancel').addEventListener('click',lpAppRequestClose);
    $('lpAppCloseX').addEventListener('click',lpAppRequestClose);
    $('lpAppToggle').addEventListener('click',lpAppToggleVisibility);
    $('lpAppDelete').addEventListener('click',lpAppDelete);
    $('lpAppDialog').addEventListener('cancel',event=>{
      // Escape uses the same confirmation, and cannot close during saving.
      event.preventDefault();
      lpAppRequestClose();
    });
    $('lpAppDialog').addEventListener('close',()=>{
      // Cleanup if the browser closes a dialog for any external reason.
      if(!lpAppBusy){
        $('lpAppForm')?.reset();
        $('lpAppExtraStores')?.replaceChildren();
        lpAppUpdateStoreCount();
        lpAppEditing='';
        lpAppInitialSnapshot=null;
        lpAppFormMessage('');
        $('lpAppFormFold').hidden=true;
      }
    });
    // Clicking or tapping the outside backdrop does not dismiss this modal.
    $('lpAppDialog').addEventListener('click',event=>{
      if(event.target===event.currentTarget)event.preventDefault();
    });
    form.addEventListener('submit',lpAppSubmit);
    $('appLotteryView').addEventListener('click',event=>{
      const edit=event.target.closest('button[data-lp-app-edit]');
      if(edit){lpAppPrepare(edit.dataset.lpAppEdit);return;}
      const view=event.target.closest('button[data-lp-app-view]');
      if(view)lpAppViewInLottery(view.dataset.lpAppView);
    });
    // Administrator moderation may still open the same editing form from
    // a public lottery card; ordinary users manage their own rows here.
    $('lotteryView').addEventListener('click',event=>{
      const edit=event.target.closest('button[data-lp-app-edit]');
      if(edit)lpAppPrepare(edit.dataset.lpAppEdit);
    });
    lpAppRender();
  }

  // ========================================
  // v21.27: Each Discord account privately manages its own lottery progress.
  // This data is NEVER added to public LivePocket JSON, reports or Discord.
  // Supabase RLS enforces user_id=auth.uid() for every operation.
  // ========================================


  // v21.84: Anonymous counts are available from the first recorded applicant.
  // Per-user identities, metadata and private notes are never sent to clients.
  const LP_RESULTS_COUNT_RPC='lottery_result_counts_v21_89';
  const LP_RESULTS_MIN_APPLICATION_ENTRIES=1;
  let lpResultsCounts=new Map(),lpResultsReady=false,lpResultsError='';
  let lpResultsUserId='',lpResultsFetchSeq=0,lpResultsLastFetch=0,lpResultsLoading=null;
  // A manual refresh has persistent user-visible progress and a completion time.
  let lpResultsManualBusy=false,lpResultsManualSuccessAt='',lpResultsManualError='';

  function lpResultsAccount(){
    const text=$('lpResultsAccount');
    if(!text)return;
    text.textContent=!supabaseClient?'共有サーバーに接続できません。':
      !authUser?'匿名集計の閲覧にはDiscordログインが必要です。画面上部の「ログイン」ボタンからログインしてください。':
      '匿名集計を表示しています。誰が応募・当選したかは公開されません。';
  }

  // Lottery-result cards show application, win and loss quantities only.
  // Participant counts remain private aggregation metadata, never UI figures.
  function lpResultsKnownEvents(){
    const entries=new Map();
    const hiddenUrls=new Set(lotteryItems.filter(item=>
      item?.app_lottery_hidden||item?.manual_card_hidden).map(item=>item.url));
    for(const item of lotteryItems){
      if(!item||item.app_lottery_hidden||item.manual_card_hidden||!safeLotteryUrl(item.url)||
         !(Number(lpResultsCounts.get(item.url)?.application_entries)>=LP_RESULTS_MIN_APPLICATION_ENTRIES))continue;
      entries.set(item.url,item);
    }
    // Use submitted ticket quantities, not the number of applicants.
    // Preserve intentionally hidden app lottery visibility.
    for(const [url,counts] of lpResultsCounts){
      if(hiddenUrls.has(url)||!(Number(counts?.application_entries)>=LP_RESULTS_MIN_APPLICATION_ENTRIES))continue;
      if(!entries.has(url)&&safeLotteryUrl(url))entries.set(url,{url});
    }
    return [...entries.values()];
  }


  // v21.86: Event target stores are public catalog metadata. Results cannot
  // be assigned to individual stores because the personal tracker has no
  // per-user store field.
  function lpResultsStoreHtml(item){
    const stores=lotteryStoreEntries(item).filter(s=>String(s?.name||'').trim());
    const areas=lotteryPrefectures(item).filter(Boolean);
    if(stores.length===1){
      const s=stores[0],pref=String(s.prefecture||areas[0]||'').trim();
      return '<div class="lp-results-store">'+
        '<span class="lp-results-store-label">🏬 対象店舗</span>'+
        '<strong>'+escape(s.name)+'</strong>'+
        (pref?'<span class="lp-results-store-area">📍 '+escape(pref)+'</span>':'')+
        '</div>';
    }
    if(stores.length>1){
      const preview=stores.slice(0,2).map(s=>s.name).join('・');
      const more=stores.length>2?' ほか'+(stores.length-2)+'店舗':'';
      const region=areas.length&&areas.length<=3
        ? '<span class="lp-results-store-area">📍 '+areas.map(escape).join('・')+'</span>' : '';
      const names=stores.slice(0,100).map(s=>'<li><strong>'+escape(s.name)+'</strong>'+
        (s.prefecture?' <span>（'+escape(s.prefecture)+'）</span>':'')+'</li>').join('');
      return '<div class="lp-results-store lp-results-store-multiple">'+
        '<span class="lp-results-store-label">🏬 対象店舗 '+stores.length+'件</span>'+
        '<strong>'+escape(preview+more)+'</strong>'+region+
        '<details class="lp-results-store-details">'+
        '<summary>店舗一覧・都道府県を見る</summary>'+
        '<ul>'+names+'</ul>'+
        (stores.length>100?'<p>最初の100店舗を表示しています。</p>':'')+
        '</details>'+
        '<p class="lp-results-store-caution">※集計口数はイベント全体の合計であり、店舗別ではありません。</p>'+
        '</div>';
    }
    return '<div class="lp-results-store lp-results-store-unknown">'+
      (areas.length?'<span class="lp-results-store-label">📍 対象地域</span>'+
        '<strong>'+areas.map(escape).join('・')+'</strong>'+
        '<span>店舗名は未確認です</span>':
        '<span class="lp-results-store-label">🏬 対象店舗</span>'+
        '<strong>店舗名・地域未確認</strong>')+
      '</div>';
  }

  // Historical observed win rate, not a guarantee for future lotteries.
  // Pending tickets are excluded instead of being treated as losing tickets.
  function lpResultsWinRate(record){
    const applications=Number(record?.application_entries);
    const won=Number(record?.won_entries);
    const lost=Number(record?.lost_entries);
    const pending=Number(record?.pending_entries);
    const decided=won+lost;
    if(![applications,won,lost,pending].every(Number.isSafeInteger)||
       applications<1||won<0||lost<0||pending<0||
       decided>applications||pending!==applications-decided)return null;
    return {
      percentage:decided>0?(won/decided*100).toFixed(1)+'%':null,
      decided,
      provisional:pending>0
    };
  }

  // Every result group starts folded. Preserve manual open/closed selections
  // while refreshing, searching, sorting or switching tabs in this session.
  let lpResultsStageOpen={waiting:false,provisional:false,confirmed:false};
  let lpResultsConfirmedSort='newest';

  // Numeric observed winning rate; do not compare displayed rounded percentages.
  function lpResultsConfirmedRate(record){
    const rate=lpResultsWinRate(record);
    return rate&&rate.decided>0
      ? Number(record.won_entries)/rate.decided
      : Number.POSITIVE_INFINITY;
  }

  function lpResultsStage(record){
    const rate=lpResultsWinRate(record);
    if(!rate||rate.decided===0)return 'waiting';
    return rate.provisional?'provisional':'confirmed';
  }

  function lpResultsRender(){
    const status=$('lpResultsStatus'),summary=$('lpResultsCounts'),list=$('lpResultsList');
    if(!status||!summary||!list)return;
    lpResultsAccount();
    const searchInput=$('lpResultsSearch'),clearButton=$('lpResultsSearchClear');
    if(searchInput&&clearButton){clearButton.hidden=false;clearButton.disabled=!searchInput.value;}
    const events=lpResultsKnownEvents();
    // Upper summary counts ONLY events without any decided wins or losses.
    const pendingOnlyEvents=events.filter(item=>{
      const count=lpResultsCounts.get(item.url);
      return Number(count?.won_entries||0)===0&&Number(count?.lost_entries||0)===0;
    });
    const applicationsTotal=pendingOnlyEvents.reduce((sum,item)=>
      sum+Number(lpResultsCounts.get(item.url)?.application_entries||0),0);
    summary.innerHTML='<span>🎟️ 応募記録あり '+pendingOnlyEvents.length+'件</span>'+
      '<span>📊 応募合計 '+applicationsTotal+'口</span>';
    if(!authUser||!supabaseClient){
      status.textContent='応募状況の匿名集計を表示するにはDiscordログインが必要です。';
      list.innerHTML='<p class="hint">画面上部の「ログイン」ボタンからログインすると、対象の抽選結果を確認できます。</p>';
      return;
    }
    const explanation='抽選管理の応募・当選・落選を口数で匿名集計しています。';
    status.textContent=lpResultsManualBusy
      ? '🔄 更新中…応募・当選情報と対象店舗を再取得しています。'
      : lpResultsError
        ? '⚠ 匿名集計を取得できませんでした：'+lpResultsError
        : lpResultsManualError
          ? '⚠ '+lpResultsManualError
          : lpResultsManualSuccessAt
            ? '✅ 更新完了（日本時間 '+lpResultsManualSuccessAt+'）／'+explanation
            : explanation+'ユーザー名・個人メモは公開しません。';
    const query=String($('lpResultsSearch')?.value||'').trim().toLocaleLowerCase();
    const filter=$('lpResultsFilter')?.value||'all';
    const matches=events.filter(item=>{
      const counts=lpResultsCounts.get(item.url);
      if(!counts||!(Number(counts.application_entries)>=LP_RESULTS_MIN_APPLICATION_ENTRIES))return false;
      const ticketField={applied:'application_entries',won:'won_entries',lost:'lost_entries'}[filter];
      if(filter!=='all'&&(!ticketField||!(Number(counts[ticketField])>=LP_RESULTS_MIN_APPLICATION_ENTRIES)))return false;
      if(!query)return true;
      const haystack=[
        lotteryCardHeading(item),
        item.product_name,item.event_title,
        globalThis.window?.TorecaStoreAliases?.name?.(item.store_name,item.prefecture)||item.store_name,
        item.prefecture,
        item.url,...lotteryStoreEntries(item).flatMap(store=>[store.name,store.prefecture])
      ].filter(Boolean).join(' ').toLocaleLowerCase();
      return haystack.includes(query);
    });
    matches.sort((a,b)=>{
      const aHas=lpResultsCounts.has(a.url),bHas=lpResultsCounts.has(b.url);
      if(aHas!==bHas)return aHas?-1:1;
      return lotteryFirstSeenTime(b)-lotteryFirstSeenTime(a);
    });

    const renderCard=item=>{
      const record=lpResultsCounts.get(item.url);
      const title=lotteryCardHeading(item);
      const storeHtml=lpResultsStoreHtml(item);
      // Four counts are ticket quantities summed across saved entries.
      // Do not show per-person applicant/winner/loser counts.
      const statusHtml='<div class="lp-results-card-summary">'+
        '<span>🎟️ 応募 '+Number(record.application_entries)+'口</span>'+
        '<span>🎉 当選 '+Number(record.won_entries)+'口</span>'+
        '<span>📪 落選 '+Number(record.lost_entries)+'口</span>'+
        '<span>⏳ 結果待ち '+Number(record.pending_entries)+'口</span>'+
        '</div>';
      const rate=lpResultsWinRate(record);
      const rateText=!rate?'算出不可':rate.percentage||'集計待ち';
      const rateNote=!rate?'登録データの確認が必要':
        '結果判明'+rate.decided+'口'+(rate.provisional?'・暫定':'');
      const rateHtml='<p class="lp-results-win-rate">'+
        '<span>🎯 当選率</span><strong>'+rateText+'</strong>'+
        '<small>（'+rateNote+'）</small></p>';
      return '<article class="lp-results-card">'+
        '<h3>'+escape(title)+'</h3>'+
        storeHtml+
        statusHtml+
        rateHtml+
        '<div class="lp-results-card-footer"><a href="'+escape(item.url)+
        '" target="_blank" rel="noopener noreferrer">抽選の詳細を開く ↗</a></div>'+
        '</article>';

    };
    const groups=[
      ['waiting','⏳','集計待ち'],
      ['provisional','📊','暫定'],
      ['confirmed','✅','確定']
    ];
    const groupHtml=groups.map(([key,icon,label])=>{
      const items=matches.filter(item=>lpResultsStage(lpResultsCounts.get(item.url))===key);
      if(key==='confirmed'&&lpResultsConfirmedSort!=='newest'){
        // Sort only finalized draws; equal rates retain the original newest order.
        const direction=lpResultsConfirmedSort==='rate_desc'?-1:1;
        items.sort((a,b)=>direction*(
          lpResultsConfirmedRate(lpResultsCounts.get(a.url))-
          lpResultsConfirmedRate(lpResultsCounts.get(b.url))));
      }
      const limited=items.slice(0,100);
      const content=items.length
        ?limited.map(renderCard).join('')+
          (items.length>limited.length
            ?'<p class="hint">この分類は最初の100件を表示しています。検索で絞り込んでください。</p>':'')
        :'<p class="hint">この分類に該当する抽選はありません。</p>';
      return '<details class="lp-results-stage" data-lp-results-stage="'+key+'"'+
        (lpResultsStageOpen[key]?' open':'')+'>'+
        '<summary class="lp-results-stage-header"><span class="lp-results-stage-title">'+
        icon+' '+label+'</span><span class="lp-results-stage-count">'+items.length+
        '件</span><span class="lp-results-stage-chevron" aria-hidden="true">⌄</span></summary>'+
        (key==='confirmed'
          ?'<div class="lp-results-confirmed-toolbar">'+
            '<label for="lpResultsConfirmedSort">並び順</label>'+
            '<select id="lpResultsConfirmedSort" data-lp-results-sort aria-label="確定した抽選の並び順">'+
              '<option value="newest"'+(lpResultsConfirmedSort==='newest'?' selected':'')+'>新着順</option>'+
              '<option value="rate_asc"'+(lpResultsConfirmedSort==='rate_asc'?' selected':'')+'>当選率：低い順（昇順）</option>'+
              '<option value="rate_desc"'+(lpResultsConfirmedSort==='rate_desc'?' selected':'')+'>当選率：高い順（降順）</option>'+
            '</select></div>'
          :'')+
        '<div class="lp-results-stage-cards">'+content+'</div></details>';
    }).join('');
    list.innerHTML=(matches.length?'':'<p class="hint">検索・表示条件に一致する抽選はありません。</p>')+groupHtml;

  }
  async function lpResultsRefresh(force=false){
    const uid=authUser?.id||'';
    lpResultsAccount();
    if(!supabaseClient||!uid){
      ++lpResultsFetchSeq;lpResultsCounts.clear();lpResultsReady=false;
      lpResultsError='';lpResultsUserId='';lpResultsLastFetch=0;
      lpResultsRender();return false;
    }
    if(!force&&lpResultsReady&&lpResultsUserId===uid&&Date.now()-lpResultsLastFetch<30000)return true;
    // Manual forced refresh always starts a new RPC; the sequence number
    // prevents an older in-flight response from replacing new results.
    if(!force&&lpResultsLoading&&lpResultsUserId===uid)return lpResultsLoading;
    const seq=++lpResultsFetchSeq;
    lpResultsUserId=uid;
    const request=(async()=>{
      try{
        const {data,error}=await supabaseClient.rpc(LP_RESULTS_COUNT_RPC);
        if(error)throw error;
        if(seq!==lpResultsFetchSeq||authUser?.id!==uid)return false;
        const rows=Array.isArray(data)?data:[];
        lpResultsCounts=new Map(rows.filter(row=>
          row&&safeLotteryUrl(row.event_url)&&
          Number(row.application_entries)>=LP_RESULTS_MIN_APPLICATION_ENTRIES
        ).map(row=>[row.event_url,{
          application_entries:Number(row.application_entries||0),
          won_entries:Number(row.won_entries||0),
          lost_entries:Number(row.lost_entries||0),
          pending_entries:Number(row.pending_entries||0)
        }]));
        lpResultsError='';lpResultsReady=true;lpResultsLastFetch=Date.now();
        // Reuse the already-authorized anonymous aggregate. No identity,
        // private account, or individual outcome is shared with other users.
        window.TorecaLotteryNotify?.syncPeerResults?.({
          userId:uid,
          counts:[...lpResultsCounts].map(([event_url,c])=>({
            event_url,won_entries:c.won_entries,lost_entries:c.lost_entries
          }))
        });
        lpResultsRender();return true;
      }catch(error){
        if(seq!==lpResultsFetchSeq||authUser?.id!==uid)return false;
        lpResultsError=String(error?.message||error);
        lpResultsRender();return false;
      }
    })();
    lpResultsLoading=request;
    try{return await request;}
    finally{if(lpResultsLoading===request)lpResultsLoading=null;}
  }


  async function lpResultsManualReload(){
    const button=$('lpResultsReload');
    if(lpResultsManualBusy)return false;
    if(!supabaseClient||!authUser){
      lpResultsManualError='Discordログインしてから更新してください。';
      lpResultsRender();
      return false;
    }
    const uid=authUser.id;
    lpResultsManualBusy=true;
    lpResultsManualError='';
    lpResultsManualSuccessAt='';
    button.disabled=true;
    button.textContent='⏳ 更新中…';
    button.setAttribute('aria-busy','true');
    lpResultsRender();
    try{
      const countsOk=await lpResultsRefresh(true);
      if(!countsOk)throw Error(lpResultsError||'応募・当選情報の取得に失敗しました。');
      // Refresh the actual source lists as well as store corrections. Promise
      // aggregation keeps manual refresh active until each request finishes.
      const requests=await Promise.allSettled([
        loadLotteryEvents(true),lpCardRefresh(true),lpLocationRefresh(true),
        lpAppRefresh(true),lpExtRefresh(true),lpCloudRefresh(true)
      ]);
      if(authUser?.id!==uid)return false;
      if(requests.some(r=>r.status==='rejected'||r.value===false)){
        lpResultsManualError='応募結果は更新できましたが、店舗・抽選情報の一部を更新できませんでした。通信状況を確認して再度お試しください。';
        return false;
      }
      lpResultsManualSuccessAt=new Intl.DateTimeFormat('ja-JP',{
        timeZone:'Asia/Tokyo',hour:'2-digit',minute:'2-digit',
        second:'2-digit',hour12:false
      }).format(new Date());
      return true;
    }catch(error){
      if(authUser?.id===uid){
        lpResultsManualError='更新できませんでした：'+String(error?.message||error);
        console.warn('抽選結果の手動更新に失敗:',error);
      }
      return false;
    }finally{
      lpResultsManualBusy=false;
      button.disabled=false;
      button.textContent='↻ 更新';
      button.removeAttribute('aria-busy');
      lpResultsRender();
    }
  }

  function lpResultsInit(){
    $('lpResultsReload').addEventListener('click',lpResultsManualReload);
    const search=$('lpResultsSearch');
    const clear=$('lpResultsSearchClear');
    search.addEventListener('input',lpResultsRender);
    // Safari's built-in search-field X may fire "search" rather than input.
    search.addEventListener('search',lpResultsRender);
    clear.addEventListener('click',()=>{
      search.value='';
      search.blur();
      lpResultsRender();
    });
    $('lpResultsFilter').addEventListener('change',lpResultsRender);
    // The confirmed-group dropdown is re-created on each render.
    $('lpResultsList').addEventListener('change',event=>{
      const select=event.target;
      if(!select?.matches?.('select[data-lp-results-sort]'))return;
      if(!['newest','rate_asc','rate_desc'].includes(select.value))return;
      lpResultsConfirmedSort=select.value;
      lpResultsStageOpen.confirmed=true;
      lpResultsRender();
    });
    $('lpResultsList').addEventListener('toggle',event=>{
      const fold=event.target;
      if(!fold?.matches?.('details[data-lp-results-stage]'))return;
      const key=fold.dataset.lpResultsStage;
      if(Object.prototype.hasOwnProperty.call(lpResultsStageOpen,key))
        lpResultsStageOpen[key]=fold.open;
    },true);
    lpResultsRender();
  }

  // The labels below are private to the authenticated Discord user.
  // Never put account names in the public result-count RPC or event catalog.
  const LP_PRIVATE_ACCOUNT_TABLE='lottery_private_accounts';
  let lpPrivateAccounts=new Map(),lpPrivateAccountUser='',lpPrivateAccountReady=false;
  let lpPrivateAccountBusy=false,lpPrivateAccountError='';

  function lpPrivateAccountDefault(){
    const active=[...lpPrivateAccounts.values()].filter(x=>!x.is_archived);
    return active.find(x=>x.is_default)||active[0]||null;
  }
  function lpPrivateAccountRows(){
    return [...lpPrivateAccounts.values()].sort((a,b)=>
      Number(b.is_default)-Number(a.is_default)||
      Number(a.is_archived)-Number(b.is_archived)||
      String(a.created_at||'').localeCompare(String(b.created_at||'')));
  }

  async function lpPrivateAccountsRefresh(force=false){
    const uid=authUser?.id||'';
    if(!uid||!supabaseClient){
      lpPrivateAccounts.clear();lpPrivateAccountUser='';
      lpPrivateAccountReady=false;lpPrivateAccountError='';
      lpPrivateAccountRender();return false;
    }
    if(!force&&lpPrivateAccountReady&&lpPrivateAccountUser===uid)return true;
    const {data,error}=await supabaseClient.from(LP_PRIVATE_ACCOUNT_TABLE)
      .select('id,label,is_default,is_archived,created_at').eq('user_id',uid)
      .order('created_at',{ascending:true}).limit(200);
    if(error)throw error;
    if(authUser?.id!==uid)return false;
    lpPrivateAccounts=new Map((data||[]).filter(x=>x?.id&&x?.label)
      .map(row=>[row.id,row]));
    lpPrivateAccountUser=uid;lpPrivateAccountReady=true;
    lpPrivateAccountError='';lpPrivateAccountRender();
    return true;
  }

  function lpPrivateAccountRender(){
    const list=$('lpPrivateAccountList'),status=$('lpPrivateAccountStatus');
    if(!list||!status)return;
    const rows=lpPrivateAccountRows();
    status.textContent=lpPrivateAccountError||
      '名前は自分だけに表示されます。パスワードや認証コードは登録しないでください。';
    list.innerHTML=rows.length?rows.map(row=>
      '<div class="lp-private-account-row" data-account-id="'+escape(row.id)+'">'+
      '<strong>'+escape(row.label)+'</strong>'+
      (row.is_default?'<span class="lp-private-default">既定</span>':'')+
      (row.is_archived?'<span class="lp-private-archived">非表示</span>':'')+
      '<div class="lp-private-actions">'+
      (!row.is_default&&!row.is_archived?'<button type="button" data-private-act="default">既定にする</button>':'')+
      '<button type="button" data-private-act="rename">名前変更</button>'+
      '<button type="button" data-private-act="archive">'+(row.is_archived?'再表示':'非表示')+'</button>'+
      '</div></div>').join(''):
      '<p class="lp-tracker-intro">アカウントを追加すると、抽選ごとに口数を割り当てられます。</p>';
  }

  async function lpPrivateAccountAction(action,id,label=''){
    if(lpPrivateAccountBusy||!authUser||!supabaseClient)return false;
    const uid=authUser.id,row=lpPrivateAccounts.get(id);
    if(action!=='add'&&!row)return false;
    lpPrivateAccountBusy=true;lpPrivateAccountError='';
    try{
      if(action==='add'||action==='rename'){
        const name=String(label||'').trim();
        if(!name||name.length>80||/[\x00-\x1f\x7f]/.test(name))
          throw Error('識別名は1～80文字で入力してください。');
        if(action==='add'){
          const {error}=await supabaseClient.from(LP_PRIVATE_ACCOUNT_TABLE)
            .insert({user_id:uid,label:name});
          if(error)throw error;
        }else{
          const {error}=await supabaseClient.from(LP_PRIVATE_ACCOUNT_TABLE)
            .update({label:name,updated_at:new Date().toISOString()})
            .eq('user_id',uid).eq('id',id);
          if(error)throw error;
        }
      }else if(action==='default'){
        const {error}=await supabaseClient.rpc(
          'lottery_set_default_private_account',{p_account_id:id});
        if(error)throw error;
      }else if(action==='archive'){
        // Archive rather than delete. Existing lottery allocations keep labels.
        const {error}=await supabaseClient.from(LP_PRIVATE_ACCOUNT_TABLE)
          .update({is_archived:!row.is_archived,is_default:false,
                   updated_at:new Date().toISOString()})
          .eq('user_id',uid).eq('id',id);
        if(error)throw error;
      }else return false;
      if(authUser?.id!==uid)return false;
      await lpPrivateAccountsRefresh(true);
      if(!lpPrivateAccountRows().some(x=>x.is_default)){
        const next=lpPrivateAccountDefault();
        if(next){
          const {error}=await supabaseClient.rpc(
            'lottery_set_default_private_account',{p_account_id:next.id});
          if(error)throw error;
          await lpPrivateAccountsRefresh(true);
        }
      }
      return true;
    }catch(error){
      if(authUser?.id===uid){
        lpPrivateAccountError='操作に失敗しました：'+String(error?.message||error);
        lpPrivateAccountRender();
      }
      return false;
    }finally{lpPrivateAccountBusy=false;}
  }

  async function lpPrivateAccountOpen(){
    if(!authUser||!supabaseClient){
      alert('応募アカウントの管理にはDiscordログインが必要です。');return;
    }
    const dialog=$('lpPrivateAccountDialog');
    if(!dialog)return;
    if(!lpPrivateAccountReady||lpPrivateAccountUser!==authUser.id){
      try{await lpPrivateAccountsRefresh(true);}
      catch(error){
        lpPrivateAccountError='アカウントの読み込みに失敗しました：'+String(error?.message||error);
      }
    }
    lpPrivateAccountRender();
    showLotteryEditorDialog(dialog);
  }

  const LP_TRACK_TABLE = 'lottery_user_entries';
  const LP_EXT_TRACK_TABLE = 'lottery_external_user_entries';
  const LP_TRACK_SELECT = 'event_url,status,application_count,won_count,lost_count,account_entries,store_name,store_prefecture,'+
    'onsite_required,onsite_done,pickup_start,pickup_end,pickup_start_time,pickup_end_time,'+
    'result_announcement_at,result_announcement_date,result_announcement_time,note,updated_at';
  function lotteryTrackTableFor(url){
    return isLivePocketEventUrl(url)?LP_TRACK_TABLE:LP_EXT_TRACK_TABLE;
  }
  const LP_TRACK_STATUSES = ['not_applied','applied','won','lost','received'];
  const LP_TRACK_LABELS = {
    not_applied:'未応募', applied:'応募済み', won:'当選・受取待ち',
    lost:'落選', received:'受取済み'
  };
  // v21.37: Group the private management list by current application status.
  const LP_TRACK_GROUPS = [
    ['applied','✉️'], ['won','🎉'], ['lost','📪'],
    ['received','✅'], ['not_applied','◻️']
  ];
  let lotteryTrackRecords = new Map();
  let lotteryTrackUserId = '';
  let lotteryTrackSequence = 0;
  let lotteryTrackLastLoad = 0;
  let lotteryTrackFetching = null;
  let lotteryTrackSaving = false;
  let lotteryTrackFilter = 'all';
  const lotteryTrackGroupExpanded = new Map([['lost', false], ['received', false]]);
  let lotteryTrackError = '';

  // Keep the location legible without expanding the existing management cards.
  function lotteryTrackCss() {
    if ($('lpTrackerStyle')) return;
    const sheet = document.createElement('style');
    sheet.id = 'lpTrackerStyle';
    sheet.textContent = `
      .lp-track-store-label{margin:6px 0 8px;font-size:.88em;line-height:1.5;color:var(--muted,#b8c9df);overflow-wrap:anywhere}\n      /* v21.28: 6 tabs for regular users, 7 for developers. */
      nav:has(button[data-tab="lotteryManage"]){grid-template-columns:repeat(6,minmax(0,1fr))}
      nav:has(button[data-tab="lotteryManage"]):has(button[data-tab="dev"]:not([hidden])){grid-template-columns:repeat(7,minmax(0,1fr))}
      nav button[data-tab="lotteryManage"]{font-size:20px}
      nav button[data-tab="lotteryManage"] span{font-size:10px}
      #lotteryManageView{padding-bottom:25px;color:var(--app-text,#172033)}
      #lotteryManageView>h2{margin:3px 0 10px}
      #lotteryManageView>.hint{color:var(--app-muted,#64748b)}
      #lpTrackerPanel{padding:14px;margin:14px 0;border:1px solid var(--app-border,#cbd5e1);border-radius:16px;background:var(--app-surface,#fff);color:var(--app-text,#172033)}
      #lpTrackerPanel h3{margin:0 0 8px;font-size:16px}
      #lpTrackerPanel .lp-tracker-intro{font-size:12px;line-height:1.65;color:var(--app-muted,#64748b);margin:5px 0 10px}
      .lp-track-counts{display:flex;gap:7px;flex-wrap:wrap;margin:8px 0}
      .lp-track-counts span{padding:5px 8px;border-radius:9px;border:1px solid var(--app-border,#cbd5e1);font-size:12px;background:var(--app-surface2,#f8fafc)}
      .lp-track-toolbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:10px 0}

      /* v21.39: Local in-app alerts for approaching pickup dates (not push). */
      .lp-pickup-alerts{display:grid;gap:10px;margin:14px 0 17px;padding:13px;
        border:2px solid #eab308;border-radius:14px;background:#fffbeb;color:#713f12}
      .lp-pickup-alerts[hidden]{display:none!important}
      .lp-pickup-alert-head{display:flex;align-items:center;justify-content:space-between;
        gap:8px;flex-wrap:wrap}
      .lp-pickup-alert-head h4{margin:0;font-size:15px;font-weight:800;color:inherit}
      .lp-pickup-alert-count{border:1px solid #ca8a04;border-radius:999px;
        padding:3px 10px;font-weight:800;font-size:12px}
      .lp-pickup-alert-row{display:flex;align-items:flex-start;justify-content:space-between;
        gap:10px;padding:10px;border:1px solid #facc15;border-radius:10px;
        background:#fffef5}
      .lp-pickup-alert-row>div{flex:1;min-width:0}
      .lp-pickup-alert-row strong{display:block;font-size:13px;line-height:1.5;
        overflow-wrap:anywhere;color:#422006}
      .lp-pickup-alert-row p{margin:5px 0 0;font-size:12px;font-weight:800;color:#854d0e}
      .lp-pickup-alert-row .lp-track-store-label{font-weight:600;line-height:1.5;overflow-wrap:anywhere}
      .lp-pickup-alert-row.urgent{border-color:#fca5a5;background:#fff1f2}
      .lp-pickup-alert-row.urgent p{color:#9f1239}
      .lp-pickup-alert-row button{flex-shrink:0;min-height:39px;
        padding:7px 10px;border:1px solid #d97706;border-radius:9px;
        background:#fff;color:#78350f;font-size:12px;font-weight:800}
      .lp-pickup-alerts .lp-pickup-alert-help{font-size:11px;line-height:1.55;
        margin:0;color:#713f12}
      html[data-theme="dark"] .lp-pickup-alerts{
        background:#332715!important;color:#fde68a!important;border-color:#b58927!important}
      html[data-theme="dark"] .lp-pickup-alert-row{
        background:#3b2d1a!important;border-color:#a16207!important}
      html[data-theme="dark"] .lp-pickup-alert-row.urgent{
        background:#44212c!important;border-color:#e87979!important}
      html[data-theme="dark"] .lp-pickup-alert-row strong{
        color:#fff5dd!important}
      html[data-theme="dark"] .lp-pickup-alert-row p,
      html[data-theme="dark"] .lp-pickup-alerts .lp-pickup-alert-help{
        color:#fde68a!important}
      html[data-theme="dark"] .lp-pickup-alert-row.urgent p{color:#fecdd3!important}
      html[data-theme="dark"] .lp-pickup-alert-row button{
        background:#4c3821!important;color:#fff3d6!important;border-color:#b58927!important}

      .lp-track-toolbar label{font-size:12px;font-weight:700}
      #lpTrackFilter{font-size:13px;min-height:38px;max-width:200px;color:var(--app-text,#172033);background:var(--app-surface2,#fff);border:1px solid var(--app-border,#cbd5e1)}
      #lpTrackReload{min-height:38px;font-size:12px}
      /* Clear, separated sections for each application status. */
      .lp-track-group{--lp-group-accent:#94a3b8;margin:17px 0 0;padding:0 12px 9px;
        border:1px solid var(--app-border,#cbd5e1);border-top:3px solid var(--lp-group-accent);
        border-radius:12px;background:var(--app-surface2,#f8fafc);color:var(--app-text,#172033)}
      .lp-track-group[data-status="applied"]{--lp-group-accent:#60a5fa}
      .lp-track-group[data-status="won"]{--lp-group-accent:#34d399}
      .lp-track-group[data-status="lost"]{--lp-group-accent:#fb923c}
      .lp-track-group[data-status="received"]{--lp-group-accent:#a78bfa}
      .lp-track-group-head{display:flex;align-items:center;justify-content:space-between;gap:8px;
        margin:0!important;padding:12px 0 9px;font-size:15px!important;font-weight:800;
        color:var(--app-text,#172033)!important;line-height:1.45}
      .lp-track-group-count{flex-shrink:0;padding:3px 9px;border-radius:999px;font-size:12px;
        background:var(--app-surface,#fff);border:1px solid var(--app-border,#cbd5e1)}
      /* Keep the count visible when a completed group is collapsed. */
      .lp-track-group-fold>summary{list-style:none;cursor:pointer;touch-action:manipulation;
        -webkit-tap-highlight-color:transparent}
      .lp-track-group-fold>summary::-webkit-details-marker{display:none}
      .lp-track-group-fold>summary::marker{content:""}
      .lp-track-group-meta{display:flex;align-items:center;gap:12px;flex-shrink:0}
      .lp-track-group-chevron{display:block;width:9px;height:9px;flex-shrink:0;
        border-right:2px solid currentColor;border-bottom:2px solid currentColor;
        transform:rotate(45deg);transition:transform .2s ease;margin:0 6px 4px 2px}
      .lp-track-group-fold[open] .lp-track-group-chevron{
        transform:rotate(225deg);margin:5px 6px 0 2px}
      .lp-track-group-fold>summary:focus-visible{
        outline:2px solid var(--app-accent,#2563eb);outline-offset:2px;border-radius:5px}
      .lp-track-row{display:flex;justify-content:space-between;gap:8px;align-items:flex-start;padding:10px 0;border-top:1px solid var(--app-border,#dbe3ed)}
      .lp-track-row>div{min-width:0;flex:1}
      .lp-track-row strong{display:block;font-size:13px;line-height:1.5;overflow-wrap:anywhere}
      .lp-track-row p{margin:4px 0;font-size:12px;color:var(--app-muted,#64748b);line-height:1.5}
      .lp-track-row button{flex-shrink:0;min-height:38px;font-size:12px}
      /* v21.38: Pickup date and deadline countdown in the won section. */
      .lp-pickup-details{display:grid;gap:6px;margin:10px 0 11px;padding:10px;
        border:1px solid var(--app-border,#cbd5e1);border-radius:10px;
        background:var(--app-surface,#fff);color:var(--app-text,#172033)}
      .lp-pickup-date-line{display:flex;align-items:baseline;flex-wrap:wrap;gap:5px 10px;
        font-size:12px;line-height:1.55}
      .lp-pickup-date-line>span{min-width:64px;font-weight:700;color:var(--app-muted,#64748b)}
      .lp-pickup-date-line>strong{display:inline;font-size:13px;font-weight:800;
        color:var(--app-text,#172033)}
      .lp-pickup-remaining{margin:3px 0 0!important;padding:8px 10px;
        border:1px solid #93c5fd;border-radius:9px;background:#eff6ff;
        color:#1d4ed8!important;font-size:14px!important;font-weight:800;
        line-height:1.5!important}
      .lp-pickup-remaining.soon,.lp-pickup-remaining.today,
      .lp-pickup-remaining.overdue{background:#fff1e6;border-color:#fbbf24;
        color:#9a3412!important}
      .lp-pickup-remaining.unregistered{background:var(--app-surface2,#f1f5f9);
        border-color:var(--app-border,#cbd5e1);color:var(--app-text,#172033)!important}
      .lp-pickup-help{margin:1px 0 0!important;font-size:10px!important;
        font-weight:500;line-height:1.5!important;color:var(--app-muted,#64748b)!important}
      html[data-theme="dark"] .lp-pickup-details{background:#172337!important}
      html[data-theme="dark"] .lp-pickup-remaining{background:#17375d;
        color:#dbeafe!important;border-color:#4c82ca}
      html[data-theme="dark"] .lp-pickup-remaining.soon,
      html[data-theme="dark"] .lp-pickup-remaining.today,
      html[data-theme="dark"] .lp-pickup-remaining.overdue{
        background:#49301c;color:#fde68a!important;border-color:#a16207}
      html[data-theme="dark"] .lp-pickup-remaining.unregistered{
        background:#263a55;color:#f1f5f9!important;border-color:#59718d}
      .lp-track-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:11px 0 0}
      .lp-track-actions button{min-height:40px;font-size:12px;padding:8px 10px}
      .lp-track-pill{display:inline-flex;align-items:center;border-radius:999px;padding:4px 9px;font-size:12px;font-weight:750;border:1px solid var(--app-border,#cbd5e1);background:var(--app-surface2,#eef2ff)}
      .lp-track-note{font-size:12px;line-height:1.5;color:var(--app-muted,#64748b);margin:7px 0}
      .lp-track-overdue{font-weight:800;color:#c2410c!important}
      .lp-track-today{font-weight:800;color:#be123c!important}
      #lpTrackStatus{font-size:12px;line-height:1.55;color:var(--app-muted,#64748b)}
      /* v21.139: stable iPhone-safe fixed header + internal scrolling. */
      #lpTrackerEditor{
        position:fixed;inset:0;margin:auto;box-sizing:border-box;
        width:min(560px,calc(100vw - 24px));max-width:calc(100vw - 24px);
        height:min(88dvh,calc(100dvh - 24px - env(safe-area-inset-top) - env(safe-area-inset-bottom)));
        max-height:calc(100dvh - 24px - env(safe-area-inset-top) - env(safe-area-inset-bottom));
        overflow:hidden;padding:0;min-width:0;border-radius:20px;
        border:1px solid var(--app-border,#cbd5e1);
        background:var(--app-surface,#fff);color:var(--app-text,#172033);
      }
      #lpTrackerEditor[open]{display:flex;flex-direction:column}
      #lpTrackerEditor::backdrop{background:#0009}
      #lpTrackerEditorBody{
        flex:1 1 auto;min-height:0;min-width:0;max-width:100%;
        box-sizing:border-box;overflow-y:auto;overflow-x:hidden;
        overscroll-behavior:contain;-webkit-overflow-scrolling:touch;
        padding:12px 17px max(24px,env(safe-area-inset-bottom));
      }
      #lpTrackerEditorBody>*{min-width:0;max-width:100%;overflow-wrap:anywhere}
      #lpTrackerForm{display:grid;gap:13px;padding:0;min-width:0;max-width:100%;width:100%}
      #lpTrackerForm>*,#lpTrackerForm label:not(.lp-check-line){
        min-width:0;max-width:100%;box-sizing:border-box;
      }
      #lpTrackerForm input:not([type=checkbox]):not([type=radio]),
      #lpTrackerForm select,#lpTrackerForm textarea{
        box-sizing:border-box;display:block;width:100%;max-width:100%;min-width:0;
      }
      #lpTrackerForm textarea[name=note]{
        min-height:110px;height:auto;max-height:none;
        resize:none;overflow-x:hidden;overflow-y:hidden;
        white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.6;
      }
      /* v21.28: Suppress global form background (#fff) inside both dialogs. */
      #lpTrackerEditor form#lpTrackerForm,#lpOnsiteEditor form#lpOnsiteForm{
        background:transparent!important;color:inherit!important;box-shadow:none!important;
        padding:0!important;margin:0!important;border:0!important;border-radius:0!important;
      }
      #lpTrackerEditor form label,#lpOnsiteEditor form label{color:var(--app-text,#172033)}
      #lpTrackerEditor input[type=checkbox]{appearance:checkbox;-webkit-appearance:checkbox;
        accent-color:#3b82f6;background:transparent;min-width:20px;flex-shrink:0}
      #lpTrackerForm label:not(.lp-check-line){display:flex;flex-direction:column;gap:5px;font-size:13px;font-weight:700}
      #lpTrackerForm select,#lpTrackerForm input[type=date],#lpTrackerForm textarea{width:100%;min-width:0;min-height:40px;border-radius:8px;padding:7px;border:1px solid var(--app-border,#cbd5e1);background:var(--app-surface2,#fff);color:var(--app-text,#172033)}
      #lpTrackerForm textarea:not([name=note]){min-height:74px;resize:vertical}
      #lpTrackerForm .lp-check-line{display:flex;align-items:center;gap:9px;font-size:13px}
      #lpTrackerForm .lp-check-line input{width:20px;height:20px}
      .lp-track-modal-actions{display:flex;gap:8px;flex-wrap:wrap}
      .lp-track-modal-actions button{min-height:42px}
      #lpOnsiteArchive{margin:10px 0 16px;border:1px solid var(--app-border,#cbd5e1);border-radius:12px;background:var(--app-surface,#fff);color:var(--app-text,#172033)}
      #lpOnsiteArchive>summary{cursor:pointer;font-weight:800;padding:13px 14px}
      .lp-onsite-archive-body{padding:0 14px 14px}
      .lp-onsite-archive-body>p{color:var(--app-muted,#64748b);font-size:12px}
      .lp-onsite-archive-controls{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:10px 0}
      .lp-onsite-archive-controls input{flex:1 1 170px;min-width:0;padding:10px;border:1px solid var(--app-border,#cbd5e1);background:var(--app-surface2,#f8fafc);color:var(--app-text,#172033);border-radius:9px}
      .lp-onsite-archive-controls button,#lpOnsiteArchiveMore{min-height:40px}
      .lp-onsite-archive-card{background:var(--app-surface2,#f8fafc);border:1px solid var(--app-border,#cbd5e1);border-radius:10px;padding:12px;margin:10px 0}
      .lp-onsite-archive-card h4{margin:0 0 7px;color:var(--app-text,#172033);font-size:15px;overflow-wrap:anywhere}
      .lp-onsite-archive-card p{margin:5px 0;color:var(--app-muted,#64748b)}
      .lp-onsite-archive-card ul{padding-left:20px;overflow-wrap:anywhere}
      .lp-onsite-archive-card li{margin:5px 0}
      .lp-onsite-archive-card a{display:inline-block;margin-top:5px}
      #lpOnsiteArchiveStatus{font-size:12px;color:var(--app-muted,#64748b);overflow-wrap:anywhere}
      .lp-onsite-shared{border:1px solid var(--app-border,#cbd5e1);border-radius:11px;padding:10px;margin:12px 0;background:var(--app-surface2,#f8fafc);font-size:12px;line-height:1.6}
      .lp-onsite-shared strong{font-size:13px;color:var(--app-text,#172033)}
      .lp-onsite-shared p{margin:4px 0;color:var(--app-muted,#64748b)}
      .lp-onsite-shared details{margin:6px 0}
      .lp-onsite-shared ul{padding-left:18px;margin:6px 0;overflow-wrap:anywhere}
      .lp-onsite-shared li{margin-bottom:5px}
      .lp-onsite-shared button{min-height:38px;margin-top:5px;font-size:12px}
      #lpOnsiteEditor{width:min(95vw,560px);max-height:90dvh;overflow:auto;border-radius:17px;border:1px solid var(--app-border,#cbd5e1);background:var(--app-surface,#fff);color:var(--app-text,#172033);padding:18px}
      #lpOnsiteEditor::backdrop{background:#0009}
      #lpOnsiteForm{display:grid;gap:12px;padding:0}
      #lpOnsiteForm label{display:flex;flex-direction:column;gap:5px;font-size:13px;font-weight:700}
      #lpOnsiteForm select,#lpOnsiteForm textarea{width:100%;min-width:0;border-radius:8px;padding:8px;border:1px solid var(--app-border,#cbd5e1);background:var(--app-surface2,#fff);color:var(--app-text,#172033)}
      #lpOnsiteForm textarea{min-height:100px;resize:vertical}
      #lpOnsiteMessage{font-size:12px;overflow-wrap:anywhere}
      html[data-theme=dark] .lp-onsite-shared{background:var(--app-surface2,#1d293c)!important}
      html[data-theme=dark] #lpOnsiteEditor{background:var(--app-surface,#172337)!important;color:var(--app-text,#eaf1ff)!important}
      html[data-theme=dark] #lpTrackerEditor{background:var(--app-surface,#172337)!important;color:var(--app-text,#eaf1ff)!important}
      html[data-theme=dark] #lpTrackerEditor form#lpTrackerForm,html[data-theme=dark] #lpOnsiteEditor form#lpOnsiteForm{
        background:transparent!important;color:var(--app-text,#eaf1ff)!important;
      }
      html[data-theme=dark] #lpTrackerEditor form label,html[data-theme=dark] #lpOnsiteEditor form label{
        color:var(--app-text,#eaf1ff)!important;
      }
      html[data-theme=dark] #lpTrackerEditor .lp-tracker-intro,html[data-theme=dark] #lpOnsiteEditor .lp-tracker-intro{
        color:var(--app-muted,#c5d4e9)!important;
      }
      html[data-theme=dark] #lpTrackerForm select,
      html[data-theme=dark] #lpTrackerForm input[type=date],
      html[data-theme=dark] #lpTrackerForm textarea,
      html[data-theme=dark] #lpOnsiteForm select,
      html[data-theme=dark] #lpOnsiteForm textarea{
        background:var(--app-surface2,#263c54)!important;
        color:var(--app-text,#f1f6ff)!important;
        border:1px solid var(--app-border,#59718d)!important;
        color-scheme:dark;
      }
      html[data-theme=dark] #lpTrackerForm textarea::placeholder,
      html[data-theme=dark] #lpOnsiteForm textarea::placeholder{color:#b9cce4!important;opacity:1}
      html[data-theme=dark] #lpTrackerEditor button:not(.primary),
      html[data-theme=dark] #lpOnsiteEditor button:not(.primary){
        background:var(--app-surface2,#263c54)!important;
        color:var(--app-text,#f1f6ff)!important;
        border-color:var(--app-border,#59718d)!important;
      }
      #lpTrackEditorMessage{font-size:12px;min-height:16px;line-height:1.5}
      html[data-theme=dark] #lpTrackerPanel,html[data-theme=dark] #lpTrackerEditor{background:var(--app-surface)!important;color:var(--app-text)!important}
      html[data-theme=dark] .lp-track-overdue{color:#fdba74!important}
      html[data-theme=dark] .lp-track-today{color:#fda4af!important}
    `;
    document.head.append(sheet);
  }

  // v21.28: Personal application management has its own navigation tab.
  // The cards in the lottery tab still provide quick registration shortcuts.
  function ensureLotteryTrackingTab() {
    if (!$('lotteryManageView')) {
      const view = document.createElement('section');
      view.id = 'lotteryManageView';
      view.className = 'view';
      view.setAttribute('aria-label', '自分の抽選管理');
      view.innerHTML = '<h2>✅ 抽選管理</h2>' +
        '<p class="hint">応募済み・当選・落選・受け取り期限を管理します。各抽選カードから記録を追加できます。</p>';
      $('lotteryView').after(view);
    }
    const lotteryButton = document.querySelector('nav button[data-tab="lottery"]');
    const registrationButton = document.querySelector('nav button[data-tab="add"]');
    let managementButton = document.querySelector('nav button[data-tab="lotteryManage"]');
    if (!managementButton && lotteryButton) {
      managementButton = document.createElement('button');
      managementButton.type = 'button';
      managementButton.dataset.tab = 'lotteryManage';
      managementButton.setAttribute('aria-label', '自分の抽選管理を開く');
      managementButton.innerHTML = '✅<span>抽選管理</span>';
      lotteryButton.after(managementButton);
    }
    // v21.96: History is folded into Register. Keep Lottery / Management
    // immediately after Register without recreating existing nav handlers.
    if (registrationButton && lotteryButton && managementButton) {
      registrationButton.after(lotteryButton, managementButton);
    }
  }

  function ensureLotteryTrackerUI() {
    if ($('lpTrackerPanel')) return;
    lotteryTrackCss();
    ensureLotteryTrackingTab();
    const container = document.createElement('section');
    container.id = 'lpTrackerPanel';
    container.setAttribute('aria-label','自分の抽選管理');
    container.innerHTML = `<h3>✅ 自分の抽選管理</h3>
      <p class="lp-tracker-intro">応募、当選、受け取り期間と「自分の現地対応完了」を非公開で管理します。現地対応が必要かどうか・対応内容は別枠で全ユーザーに共有します。</p>
      <section id="lpResultAlerts" class="lp-pickup-alerts" aria-label="抽選結果発表のお知らせ" hidden></section>
      <section id="lpPickupAlerts" class="lp-pickup-alerts" aria-label="当選商品の受取期限のお知らせ" hidden></section>
      <p id="lpTrackStatus" role="status" aria-live="polite"></p>
      <button type="button" id="lpPrivateAccountManage" class="lp-private-account-manage">🔒 応募アカウントを管理（自分だけ）</button>
      <div id="lpTrackCounts" class="lp-track-counts"></div>
      <div class="lp-track-toolbar"><label for="lpTrackFilter">自分の記録を表示</label>
        <select id="lpTrackFilter"><option value="all">すべて</option><option value="applied">応募済み</option><option value="won">当選・受取待ち</option><option value="lost">落選</option><option value="received">受取済み</option><option value="not_applied">未応募</option><option value="onsite">現地対応待ち</option></select>
        <button type="button" id="lpTrackReload">記録を更新</button>
        <button type="button" id="lpTrackExportExcel">📥 Excel出力</button></div>
      <div id="lpTrackList"></div>`;
    $('lotteryManageView').append(container);
    $('lpTrackFilter').addEventListener('change', e => {
      lotteryTrackFilter = e.target.value;
      if (lotteryTrackGroupExpanded.has(lotteryTrackFilter)) {
        lotteryTrackGroupExpanded.set(lotteryTrackFilter, true);
      }
      renderLotteryTrackerSummary();
    });
    // Preserve the fold state when Supabase refreshes or a record is edited.
    $('lpResultAlerts').addEventListener('click',lotteryTrackerHandleClick);
    $('lpTrackList').addEventListener('toggle', ({target}) => {
      if (target?.matches?.('details.lp-track-group-fold')) {
        lotteryTrackGroupExpanded.set(target.dataset.status, target.open);
      }
    }, true);
    $('lpTrackReload').addEventListener('click',()=>refreshLotteryTrackerForAccount(true));
    $('lpTrackExportExcel').addEventListener('click',lotteryTrackerExportExcel);
    const dialog = document.createElement('dialog');
    dialog.id = 'lpTrackerEditor';
    dialog.setAttribute('aria-label','抽選の個別管理');
    // Only the explicit Close button, successful Save, or Delete may
    // dismiss this editor. Never discard in-progress counts on a backdrop tap.
    // Browsers supporting closedby also disable light-dismiss explicitly.
    dialog.setAttribute('closedby','closerequest');
    dialog.setAttribute('aria-labelledby','lpTrackDialogTitle');
    dialog.innerHTML = '<div class="lp-track-sticky-bar">'+
      '<h3 id="lpTrackDialogTitle" class="lp-track-modal-title" tabindex="-1" autofocus data-dialog-title-focus>✅ 抽選の個別管理</h3>'+
      '<button type="button" id="lpTrackStickyClose" aria-label="個別管理を閉じる" title="閉じる">×</button>'+
      '</div><div id="lpTrackerEditorBody"></div>';
    document.body.append(dialog);
    // Compare the live form and account rows, including additions/removals.
    // This prevents accidental loss of edits when closing with ×, Close, or Escape.
    let lpTrackInitialSnapshot='';
    const lpTrackSnapshot=()=>{
      const form=$('lpTrackerForm');
      if(!form)return '';
      return JSON.stringify([...form.querySelectorAll('input,select,textarea')].map(el=>[
        el.name||el.getAttribute('data-lp-account-id')||el.getAttribute('data-lp-account-outcome')||
        [...el.attributes].find(a=>a.name.startsWith('data-lp-'))?.name||'',
        el.type==='checkbox'||el.type==='radio'?el.checked:el.value
      ]));
    };
    const lpTrackCloseRequested=()=>{
      if(!dialog.open||lotteryTrackSaving)return;
      if(lpTrackSnapshot()!==lpTrackInitialSnapshot &&
        !confirm('変更内容が保存されていません。保存せずに閉じますか？'))return;
      dialog.close();
    };
    dialog._captureTrackSnapshot=()=>{lpTrackInitialSnapshot=lpTrackSnapshot();};
    $('lpTrackStickyClose').addEventListener('click',lpTrackCloseRequested);
    dialog.addEventListener('cancel',event=>{event.preventDefault();lpTrackCloseRequested();});
    dialog.addEventListener('close',()=>{lpTrackInitialSnapshot='';});
    const accountDialog=document.createElement('dialog');
    accountDialog.id='lpPrivateAccountDialog';
    accountDialog.setAttribute('aria-label','自分専用の応募アカウント');
    accountDialog.innerHTML='<h3 tabindex="-1" autofocus data-dialog-title-focus>🔒 応募アカウント管理</h3>'+
      '<p class="lp-tracker-intro">アカウントの識別名を登録できます。既定のアカウントは各抽選で最初に選択されます。本人以外には非公開です。</p>'+
      '<form id="lpPrivateAccountForm"><label>識別名（パスワードは入力しない）'+
      '<input type="text" name="label" maxlength="80" required placeholder="例：メイン／サブ1" autocomplete="off"></label>'+
      '<button type="submit">➕ 追加</button></form>'+
      '<div id="lpPrivateAccountList"></div>'+
      '<p id="lpPrivateAccountStatus" role="status" aria-live="polite"></p>'+
      '<button type="button" id="lpPrivateAccountClose">閉じる</button>';
    document.body.append(accountDialog);
    $('lpPrivateAccountManage').addEventListener('click',lpPrivateAccountOpen);
    $('lpPrivateAccountClose').addEventListener('click',()=>accountDialog.close());
    accountDialog.addEventListener('click',e=>{
      if(e.target===accountDialog)accountDialog.close();
    });
    $('lpPrivateAccountForm').addEventListener('submit',async e=>{
      e.preventDefault();
      const form=e.currentTarget;
      const name=String(form.elements.namedItem('label')?.value||'');
      if(await lpPrivateAccountAction('add','',name))form.reset();
    });
    $('lpPrivateAccountList').addEventListener('click',async e=>{
      const button=e.target.closest('button[data-private-act]');
      if(!button)return;
      const id=button.closest('[data-account-id]')?.dataset.accountId||'';
      const account=lpPrivateAccounts.get(id);
      if(!account)return;
      const action=button.dataset.privateAct;
      if(action==='rename'){
        const name=prompt('新しい識別名（パスワードは入力しない）',account.label);
        if(name!==null)await lpPrivateAccountAction('rename',id,name);
      }else if(action==='archive'){
        if(confirm(account.is_archived?'このアカウントを再表示しますか？':
          '一覧から非表示にしますか？過去の応募内訳は残ります。'))
          await lpPrivateAccountAction(action,id);
      }else if(action==='default')await lpPrivateAccountAction(action,id);
    });
    lpPrivateAccountRender();
    renderLotteryTrackerSummary();
  }

  function lotteryTrackRecord(url) {
    return lotteryTrackRecords.get(url) || null;
  }

  function lotteryTrackAnnouncement(row) {
    const date = lotteryScheduleDate(row.result_announcement_date);
    const legacy = String(row.result_announcement_at || '');
    const legacyDate = lotteryScheduleDate(legacy.slice(0,10));
    return {
      result_announcement_date:date || legacyDate,
      result_announcement_time:date ? lotteryScheduleTime(row.result_announcement_time) :
        legacyDate ? lotteryScheduleTime(legacy.slice(11,16)) : ''
    };
  }

  function lotteryTrackClean(row) {
    if (!row || !safeLotteryUrl(row.event_url)) return null;
    const status=LP_TRACK_STATUSES.includes(row.status)?row.status:'not_applied';
    const n=Number(row.application_count||0),w=Number(row.won_count||0),l=Number(row.lost_count||0);
    // Gracefully read a status-only row from a previous app version.
    const applications=Math.max(Number.isInteger(n)?n:0,status==='not_applied'?0:1);
    const won=Math.max(Number.isInteger(w)?w:0,
      (status==='won'||status==='received')&&w===0&&l===0?1:0);
    const lost=Math.max(Number.isInteger(l)?l:0,status==='lost'&&l===0&&w===0?1:0);
    return {
      event_url:row.event_url,
      status,
      application_count:applications,won_count:Math.min(won,applications),
      lost_count:Math.min(lost,applications-Math.min(won,applications)),
      store_name:typeof row.store_name==='string'?row.store_name.trim().slice(0,200):'',
      store_prefecture:typeof row.store_prefecture==='string'?row.store_prefecture.trim().slice(0,80):'',
      account_entries:Array.isArray(row.account_entries)?
        row.account_entries.filter(x=>x&&typeof x.account_id==='string')
          .map(x=>({account_id:x.account_id,
            application_count:Number(x.application_count)||0,
            won_count:Number(x.won_count)||0,lost_count:Number(x.lost_count)||0,
            received_count:Number(x.received_count)>0?1:0,
            store_name:typeof x.store_name==='string'?x.store_name.slice(0,200):'',
            store_prefecture:typeof x.store_prefecture==='string'?
              x.store_prefecture.slice(0,80):''})):[],
      onsite_required:row.onsite_required === true,
      onsite_done:row.onsite_done === true,
      pickup_start:/^\d{4}-\d{2}-\d{2}$/.test(row.pickup_start||'')?row.pickup_start:'',
      pickup_start_time:/^\d{2}:\d{2}/.test(row.pickup_start_time||'')?row.pickup_start_time.slice(0,5):'',
      pickup_end:/^\d{4}-\d{2}-\d{2}$/.test(row.pickup_end||'')?row.pickup_end:'',
      pickup_end_time:/^\d{2}:\d{2}/.test(row.pickup_end_time||'')?row.pickup_end_time.slice(0,5):'',
      ...lotteryTrackAnnouncement(row),
      note:typeof row.note==='string'?row.note.slice(0,500):'',
      updated_at:row.updated_at||''
    };
  }

  async function refreshLotteryTrackerForAccount(force = false) {
    const user = authUser?.id || '';
    if (!user || !supabaseClient) {
      $('lpTrackerEditor')?.close();
      $('lpPrivateAccountDialog')?.close();
      ++lotteryTrackSequence;
      lotteryTrackUserId = '';
      lotteryTrackRecords.clear();
      lpPrivateAccounts.clear();lpPrivateAccountUser='';lpPrivateAccountReady=false;
      lpPrivateAccountError='';lpPrivateAccountRender();
      lotteryTrackError = '';
      lotteryTrackLastLoad = 0;
      renderLotteryTrackerSummary();
      if ($('lpCards')) renderLottery();
      return;
    }
    if (!force && user === lotteryTrackUserId && Date.now()-lotteryTrackLastLoad < 45000) return;
    if (lotteryTrackFetching && user === lotteryTrackUserId) return lotteryTrackFetching;
    const seq = ++lotteryTrackSequence;
    if (lotteryTrackUserId !== user) {
      // Do not leave a previous user's private labels visible in an open modal.
      $('lpTrackerEditor')?.close();
      $('lpPrivateAccountDialog')?.close();
      lotteryTrackRecords.clear();
      lpPrivateAccounts.clear();lpPrivateAccountUser='';lpPrivateAccountReady=false;
      lotteryTrackLastLoad = 0;
    }
    lotteryTrackUserId = user;
    const run = (async() => {
      try {
        const fetched=await Promise.all([
          ...[LP_TRACK_TABLE,LP_EXT_TRACK_TABLE].map(table=>
            supabaseClient.from(table)
              .select(LP_TRACK_SELECT)
              .eq('user_id',user).order('updated_at',{ascending:false}).limit(3000)),
          supabaseClient.from(LP_PRIVATE_ACCOUNT_TABLE)
            .select('id,label,is_default,is_archived,created_at').eq('user_id',user)
            .order('created_at',{ascending:true}).limit(200)
        ]);
        for(const response of fetched)if(response.error)throw response.error;
        if (seq !== lotteryTrackSequence || authUser?.id !== user) return;
        lotteryTrackRecords = new Map(fetched.slice(0,2).flatMap(x=>x.data||[])
          .map(lotteryTrackClean).filter(Boolean).map(x=>[x.event_url,x]));
        lpPrivateAccounts=new Map((fetched[2].data||[]).filter(x=>x?.id&&x?.label)
          .map(x=>[x.id,x]));
        lpPrivateAccountUser=user;lpPrivateAccountReady=true;lpPrivateAccountError='';
        lpPrivateAccountRender();
        lotteryTrackError='';
        lotteryTrackLastLoad=Date.now();
      } catch(e) {
        if (seq !== lotteryTrackSequence || authUser?.id !== user) return;
        lotteryTrackError='クラウド同期に失敗しました。SQLの設定と通信をご確認ください：'+String(e.message||e);
      } finally {
        if (seq === lotteryTrackSequence) {
          renderLotteryTrackerSummary();
          if ($('lpCards')) renderLottery();
          // When private rows first arrive, check already-recorded results.
          if(!lotteryTrackError&&authUser?.id===user&&
             [...lotteryTrackRecords.values()].some(r=>
               r.status==='applied'&&r.application_count>0)){
            void lpResultsRefresh();
          }
        }
      }
    })();
    lotteryTrackFetching=run;
    try {await run;} finally {if (lotteryTrackFetching===run) lotteryTrackFetching=null;}
  }

  function lotteryTrackPickupMessage(record) {
    if (!record || record.status!=='won') return '';
    // Japan date-only deadline, never reinterpret as a UTC instant.
    const tokyo = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
    const start = record.pickup_start || '';
    const end = record.pickup_end || '';
    if (end && (tokyo>end||(tokyo===end&&record.pickup_end_time&&Date.now()>Date.parse(end+'T'+record.pickup_end_time+':00+09:00')))) return '⚠ 受取期限を過ぎています：'+end+(record.pickup_end_time?' '+record.pickup_end_time:'');
    if (end && tokyo === end) return '⚠ 今日が受取期限：'+end+(record.pickup_end_time?' '+record.pickup_end_time:'');
    if (start && tokyo < start) return '受取開始：'+start+(end?' ／ 期限：'+end:'');
    if (start && end) return '受取期間：'+start+' ～ '+end;
    if (end) return '受取期限：'+end;
    if (start) return '受取開始：'+start;
    return '受取期間：未登録';
  }

  // v21.38: Pickup dates contain no end-of-day cutoff time. Count down to
  // the START (00:00 JST) of the deadline date, never a made-up closing time.
  function lotteryPickupDateText(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return '未登録';
    const parts=value.split('-').map(Number);
    const day=new Date(Date.UTC(parts[0],parts[1]-1,parts[2]));
    const weekday='日月火水木金土'[day.getUTCDay()];
    return parts[0]+'/'+String(parts[1]).padStart(2,'0')+'/'+
      String(parts[2]).padStart(2,'0')+'（'+weekday+'）';
  }

  function lotteryPickupRemaining(end, now=Date.now(), endTime='') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(end || '')) {
      return {text:'⚠ 受取期限未登録',style:'unregistered'};
    }
    const today=new Intl.DateTimeFormat('sv-SE',{
      timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'
    }).format(new Date(now));
    if (today>end || (today===end && endTime && Date.parse(end+'T'+endTime+':00+09:00')<now)) return {text:'⚠ 受取期限を過ぎています',style:'overdue'};
    if (today===end && !endTime) return {text:'⚠ 今日が受取期限日',style:'today'};
    const deadlineDateStart=Date.parse(end+'T'+(endTime||'00:00')+':00+09:00');
    if (!Number.isFinite(deadlineDateStart)) return {text:'⚠ 期限日を確認してください',style:'unregistered'};
    const remaining=Math.max(0,deadlineDateStart-now);
    const days=Math.floor(remaining/86400000);
    const hours=Math.floor((remaining%86400000)/3600000);
    return {text:'⏳ 期限日まで あと'+(days?days+'日':'')+hours+'時間',
      style:days<3?'soon':'normal'};
  }

  function lotteryPickupDetailsHtml(record) {
    if (!record || record.status!=='won') return '';
    const remaining=lotteryPickupRemaining(record.pickup_end,Date.now(),record.pickup_end_time);
    const help=record.pickup_end
      ? (record.pickup_end_time?'※登録した受取終了時刻（日本時間）を基準に表示します。':'※終了時刻が未登録のため、期限日午前0時までの目安です。公式案内で確認してください。')
      : '管理ボタンから受取期限を登録できます。実際の終了時刻は公式案内で確認してください。';
    return '<div class="lp-pickup-details" aria-label="受け取り期間と期限日の案内">'+
      '<div class="lp-pickup-date-line"><span>受取開始</span><strong>'+
        escape(lotteryPickupDateText(record.pickup_start)+(record.pickup_start_time?' '+record.pickup_start_time:''))+'</strong></div>'+
      '<div class="lp-pickup-date-line"><span>受取期限</span><strong>'+
        escape(lotteryPickupDateText(record.pickup_end)+(record.pickup_end_time?' '+record.pickup_end_time:''))+'</strong></div>'+
      '<p class="lp-pickup-remaining '+remaining.style+'">'+escape(remaining.text)+'</p>'+
      '<p class="lp-pickup-help">'+escape(help)+'</p></div>';
  }

  function lotteryTrackItemName(url) {
    const item=lotteryItems.find(x=>x.url===url);
    // If another registrant has hidden their app event, preserve personal
    // application history without exposing an unusable synthetic event URL.
    if (!item) return lpAppEventId(url)?'アプリ抽選（登録情報が非表示または削除済み）':url;
    return String(item.official_event_title || item.product_name || (item.event_title_provisional?'':item.event_title) || item.store_name || url).trim().slice(0,160);
  }

  // Show the actual store alongside the product in private lottery management.
  // Prefer explicit store records; never guess a prefecture from the name.
  function lotteryTrackStoreLabel(url,record=null) {
    const selected=record?lpTrackerChosenStores(record):[];
    if(selected.length)return selected.map(store=>store.name+
      (store.prefecture?'（'+store.prefecture+'）':'')).join(' ／ ');
    const item=lotteryItems.find(x=>x.url===url);
    if(!item)return '店舗情報なし（掲載終了・非表示の可能性）';
    const stores=lotteryStoreEntries(item);
    const unique=[...new Map(stores.map(x=>[x.name.trim()+'|'+(x.prefecture||''),x])).values()];
    if(unique.length===1){
      const store=unique[0];
      return store.name.trim()+(store.prefecture?'（'+store.prefecture+'）':'');
    }
    if(unique.length>1)return '対象店舗 '+unique.length+'件：'+unique.slice(0,3).map(x=>x.name.trim()).join(' ／ ')+(unique.length>3?' ほか':'');
    const store=globalThis.window?.TorecaStoreAliases?.resolve?.(item.store_name,item.prefecture)||
      {name:String(item.store_name||'').trim(),prefecture:String(item.prefecture||'').trim()};
    return store.name ? store.name+(store.prefecture?'（'+store.prefecture+'）':'') : '店舗未確認';
  }

  // Names and account allocation details appear ONLY in the signed-in
  // owner's personal tracker, never in the shared result or public cards.
  function lotteryTrackPrivateAccountSummary(record){
    if(!authUser||!lpPrivateAccountReady||!record)return '';
    const assigned=Array.isArray(record.account_entries)?record.account_entries:[];
    const items=assigned.filter(row=>Number(row.application_count)>0)
      .map(row=>{
        const profile=lpPrivateAccounts.get(row.account_id);
        const name=profile?.label||'登録済みアカウント';
        const quantity=Number(row.application_count)||0;
        const raw={name:String(row.store_name||'').trim(),
          prefecture:String(row.store_prefecture||'').trim()};
        const store=globalThis.window?.TorecaStoreAliases?.resolve?.(raw)||raw;
        return '<span>'+escape(name)+'：'+quantity+'口'+
          (store.name?'／'+escape(store.name+(store.prefecture?'（'+store.prefecture+'）':'')):'')+'</span>';
      });
    const used=assigned.reduce((n,row)=>n+(Number(row.application_count)||0),0);
    const unassigned=Math.max(0,Number(record.application_count||0)-used);
    if(unassigned>0)items.push('<span>未割当：'+unassigned+'口</span>');
    return items.length
      ? '<p class="lp-track-private-accounts">🔒 応募アカウント（本人のみ）'+
          items.join(' ／ ')+'</p>'
      : '';
  }

  function lotteryTrackSort(a,b) {
    const priority = r => r.status==='won' ? 0 : lotteryOnsiteSummary(r.event_url).state==='required' && !r.onsite_done ? 1 : r.status==='applied' ? 2 : r.status==='not_applied' ? 3 : r.status==='received' ? 4 : 5;
    if(priority(a)!==priority(b))return priority(a)-priority(b);
    // For won items: the closest dated deadline first, unknown dates last.
    if(a.status==='won'&&b.status==='won'){
      const aEnd=a.pickup_end || '9999-12-31';
      const bEnd=b.pickup_end || '9999-12-31';
      if(aEnd!==bEnd)return aEnd.localeCompare(bEnd);
      const aStart=a.pickup_start || '9999-12-31';
      const bStart=b.pickup_start || '9999-12-31';
      if(aStart!==bStart)return aStart.localeCompare(bStart);
    }
    return String(b.updated_at).localeCompare(String(a.updated_at));
  }

  // v21.39: Show reminders ONLY inside the private management tab.
  // No system push permission or background worker is needed.
  const LP_PICKUP_ALERT_DAYS = 3;
  function lotteryPickupAlertItems(records, now = Date.now()) {
    const today = new Intl.DateTimeFormat('sv-SE',{
      timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'
    }).format(new Date(now));
    const dayAsUtc = iso => Date.UTC(
      Number(iso.slice(0,4)),Number(iso.slice(5,7))-1,Number(iso.slice(8,10))
    );
    return records.filter(r => r.status==='won' &&
      /^\d{4}-\d{2}-\d{2}$/.test(r.pickup_end || '')).map(record => {
      const days = Math.round((dayAsUtc(record.pickup_end)-dayAsUtc(today))/86400000);
      const level = days<0?'overdue':days===0?'today':'soon';
      return {record,days,level};
    }).filter(x => x.days<=LP_PICKUP_ALERT_DAYS)
      .sort((a,b) => a.record.pickup_end.localeCompare(b.record.pickup_end));
  }

  // Private in-app announcement for results whose scheduled publication time has arrived.
  // Keep shown until the user sets an outcome; no false push-notification claim.
  function renderLotteryResultAlerts(records){
    const root=$('lpResultAlerts');
    if(!root)return;
    if(!authUser||!supabaseClient){root.hidden=true;root.replaceChildren();return;}
    const now=new Date();
    const date=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo',
      year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
    const clock=new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',
      hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(now);
    const due=records.filter(r=>r.status==='applied' && r.result_announcement_date &&
      (r.result_announcement_date<date ||
        (r.result_announcement_date===date && r.result_announcement_time<=clock)))
      .sort((a,b)=>a.result_announcement_date.localeCompare(b.result_announcement_date) ||
        a.result_announcement_time.localeCompare(b.result_announcement_time));
    root.hidden=!due.length;
    if(!due.length){root.replaceChildren();return;}
    root.innerHTML='<div class="lp-pickup-alert-head"><h4>🔔 抽選結果発表のお知らせ</h4>'+
      '<span class="lp-pickup-alert-count">'+due.length+'件</span></div>'+
      due.slice(0,20).map(r=>'<div class="lp-pickup-alert-row urgent"><div>'+
        '<strong>'+escape(lotteryTrackItemName(r.event_url))+'</strong>'+
        '<p class="lp-track-store-label">📍 店舗：'+escape(lotteryTrackStoreLabel(r.event_url,r))+'</p>'+
        '<p>結果発表予定：'+escape(lotteryScheduleText(r.result_announcement_date,r.result_announcement_time))+
        ' ／ 当落を確認してください</p></div>'+
        '<button type="button" data-lp-track="edit" data-url="'+escape(r.event_url)+'">結果を記録</button></div>').join('');
  }

  function renderLotteryPickupAlerts(records) {
    const root=$('lpPickupAlerts');
    if(!root)return;
    if(!authUser || !supabaseClient) {
      root.hidden=true;
      root.replaceChildren();
      return;
    }
    const alerts=lotteryPickupAlertItems(records);
    if(!alerts.length) {
      root.hidden=true;
      root.replaceChildren();
      return;
    }
    const visible=alerts.slice(0,15);
    root.innerHTML='<div class="lp-pickup-alert-head">'+
      '<h4>🔔 受取期限のお知らせ</h4><span class="lp-pickup-alert-count">'+
      alerts.length+'件</span></div>'+
      visible.map(({record,days,level}) => {
        const label=level==='overdue'?'⚠ 期限日を過ぎています':
          level==='today'?'⚠ 今日が受取期限日':'あと'+days+'日で受取期限日';
        return '<div class="lp-pickup-alert-row '+
          (level==='soon'?'':'urgent')+'"><div>'+
          '<strong>'+escape(lotteryTrackItemName(record.event_url))+'</strong>'+
          '<p class="lp-track-store-label">📍 店舗：'+escape(lotteryTrackStoreLabel(record.event_url,record))+'</p>'+
          '<p>'+escape(label+'：'+lotteryPickupDateText(record.pickup_end)+(record.pickup_end_time?' '+record.pickup_end_time:''))+'</p>'+
          '</div><button type="button" data-lp-track="edit" data-url="'+
          escape(record.event_url)+'">管理</button></div>';
      }).join('')+
      (alerts.length>15?'<p class="lp-pickup-alert-help">ほか'+
        (alerts.length-15)+'件も受取期限の確認が必要です。</p>':'')+
      '<p class="lp-pickup-alert-help">※終了時刻は登録されていません。実際の受取条件・締切時刻は公式案内で確認してください。</p>';
    root.hidden=false;
  }

  function renderLotteryTrackerSummary() {
    const host=$('lpTrackerPanel');
    if(!host)return;
    const status=$('lpTrackStatus');
    if(!supabaseClient || !authUser){
      status.textContent='Discordログインすると、自分専用の応募・当選記録を保存できます。画面上部の「ログイン」ボタンからログインしてください。';
      $('lpTrackCounts').replaceChildren();
      $('lpTrackList').innerHTML='';
      renderLotteryResultAlerts([]);
      renderLotteryPickupAlerts([]);
      window.TorecaLotteryNotify?.clear?.();
      return;
    }
    status.textContent=lotteryTrackError || '🔒 自分のDiscordアカウントに非公開で保存します。';
    const itemsByUrl=new Map(lotteryItems.map(item=>[item.url,item]));
    const records=[...lotteryTrackRecords.values()].map(record=>({
      ...record,...lotteryTrackerSchedule(record,itemsByUrl.get(record.event_url))
    }));
    const reminderRecords=records.filter(record=>lotteryRegionAllowed(itemsByUrl.get(record.event_url)));
    renderLotteryResultAlerts(reminderRecords);
    renderLotteryPickupAlerts(reminderRecords);
    // Pass only personal reminder fields; never expose account names or notes.
    window.TorecaLotteryNotify?.sync?.({
      userId:authUser.id,
      records:reminderRecords.map(r=>({
        event_url:r.event_url,
        title:lotteryTrackItemName(r.event_url),
        store_label:lotteryTrackStoreLabel(r.event_url,r),
        status:r.status,
        application_count:r.application_count,
        won_count:r.won_count,
        lost_count:r.lost_count,
        result_announcement_date:r.result_announcement_date,
        result_announcement_at:r.result_announcement_time ?
          r.result_announcement_date+'T'+r.result_announcement_time : '',
        pickup_end:r.pickup_end,
        pickup_end_time:r.pickup_end_time
      }))
    });
    // Aggregate data can finish loading before private application records.
    // In that case, replay the latest same-user totals immediately.
    if(lpResultsReady&&lpResultsUserId===authUser.id){
      window.TorecaLotteryNotify?.syncPeerResults?.({
        userId:authUser.id,
        counts:[...lpResultsCounts].map(([event_url,c])=>({
          event_url,won_entries:c.won_entries,lost_entries:c.lost_entries
        }))
      });
    }
    const counts=[
      ['応募済み',records.filter(x=>x.status==='applied').length],
      ['当選・受取待ち',records.filter(x=>x.status==='won').length],
      ['落選',records.filter(x=>x.status==='lost').length],
      ['受取済み',records.filter(x=>x.status==='received').length],
      ['自分の現地対応未完了',records.filter(x=>lotteryOnsiteSummary(x.event_url).state==='required'&&!x.onsite_done).length]
    ];
    $('lpTrackCounts').innerHTML=counts.map(([label,n])=>`<span>${escape(label)} <strong>${n}</strong>件</span>`).join('');
    const filtered=records.filter(x=>lotteryTrackFilter==='all' ||
      (lotteryTrackFilter==='onsite'?lotteryOnsiteSummary(x.event_url).state==='required'&&!x.onsite_done:x.status===lotteryTrackFilter))
      .sort(lotteryTrackSort);
    // Keep the existing 100-entry display cap and sorting within each status.
    const displayed=filtered.slice(0,100);
    const sections=LP_TRACK_GROUPS.map(([key,icon])=>{
      const group=displayed.filter(x=>x.status===key);
      if(!group.length)return '';
      const total=filtered.filter(x=>x.status===key).length;
      const renderRow=x=>{
        const manualCard=itemsByUrl.get(x.event_url);
        const announcement=lotteryScheduleText(x.result_announcement_date,x.result_announcement_time);
        const purchase=lotteryPurchasePeriodText(x);
        const msg=x.status==='won' ? '' : lotteryTrackPickupMessage(x);
        const warn=msg.startsWith('⚠') ? (msg.includes('今日')?'lp-track-today':'lp-track-overdue'):'';
        const onsite=lotteryOnsiteSummary(x.event_url).state==='required'
          ? `<p>自分の現地対応：${x.onsite_done?'完了':'未完了'}</p>`:'';
        return `<div class="lp-track-row"><div>
          <strong>${escape(lotteryTrackItemName(x.event_url))}</strong>
          <p class="lp-track-store-label">📍 店舗：${escape(lotteryTrackStoreLabel(x.event_url,x))}</p>
          ${onsite}
          <p class="lp-track-quantity-summary">🎟️ 応募 ${x.application_count}口 ／ 🎉 当選 ${x.won_count}口 ／ 📪 落選 ${x.lost_count}口</p>
          ${announcement?`<p>抽選発表日：${escape(announcement)}</p>`:''}
          ${purchase&&x.status!=='won'?`<p>購入・受取期間：${escape(purchase)}</p>`:''}
          ${lotteryTrackPrivateAccountSummary(x)}
          ${x.status==='won'?lotteryPickupDetailsHtml(x):''}
          ${msg?`<p class="${warn}">${escape(msg)}</p>`:''}
          ${lpAppEventId(x.event_url) ? (manualCard?.app_lottery_source_url?'<a href="'+escape(manualCard.app_lottery_source_url)+'" target="_blank" rel="noopener noreferrer" style="font-size:12px">'+(manualCard.manual_registration_method==='in_store'?'店頭応募の案内':'アプリ公式案内')+' ↗</a>'
          :manualCard?.manual_registration_method==='in_store'?'<p>🏬 応募店舗で確認</p>':'<p>📱 アプリ内で確認</p>') : '<a href="'+escape(x.event_url)+'" target="_blank" rel="noopener noreferrer" style="font-size:12px">公式ページ ↗</a>'}
        </div><button type="button" data-lp-track="edit" data-url="${escape(x.event_url)}">管理</button></div>`;
      };
      // Group by the shared product master where available. Unknown products
      // remain together without treating an event title as a product name.
      const products=new Map();
      for(const record of group){
        const item=itemsByUrl.get(record.event_url);
        const name=String(item?.product_name||'').trim()||'商品未確認';
        const id=item?.catalog_product_id ? 'id:'+item.catalog_product_id : 'name:'+name.normalize('NFKC');
        if(!products.has(id))products.set(id,{name,records:[]});
        products.get(id).records.push(record);
      }
      const rows=[...products.values()].map(product=>
        `<details class="lp-track-product-group" open><summary><strong>📦 ${escape(product.name)}</strong> <span>（${product.records.length}件）</span></summary>${product.records.map(renderRow).join('')}</details>`
      ).join('');
      if(lotteryTrackGroupExpanded.has(key)){
        const label=escape(LP_TRACK_LABELS[key]);
        return `<details class="lp-track-group lp-track-group-fold" data-status="${key}" aria-label="${label}" ${lotteryTrackGroupExpanded.get(key)?'open':''}>
          <summary class="lp-track-group-head"><span>${icon} ${label}</span>
            <span class="lp-track-group-meta"><span class="lp-track-group-count">${total}件</span>
            <span class="lp-track-group-chevron" aria-hidden="true"></span></span>
          </summary>${rows}</details>`;
      }
      return `<section class="lp-track-group" data-status="${key}" aria-label="${escape(LP_TRACK_LABELS[key])}">
        <h4 class="lp-track-group-head"><span>${icon} ${escape(LP_TRACK_LABELS[key])}</span>
        <span class="lp-track-group-count">${total}件</span></h4>${rows}</section>`;
    }).join('');
    $('lpTrackList').innerHTML=filtered.length
      ? sections+(filtered.length>100?'<p class="lp-tracker-intro">最初の100件を表示しています。絞り込みでほかの記録を表示できます。</p>':'')
      : `<p class="lp-tracker-intro">${records.length?'該当する管理記録はありません。':'まだ記録はありません。各抽選の「応募済みにする」から登録できます。'}</p>`;
  }


  // v21.103: private per-user Excel export, matching the supplied 2-row template.
  // All workbook generation happens locally in the browser; never use shared results.
  function lpExportExcelLibrary(){
    if(window.XLSX)return Promise.resolve(window.XLSX);
    if(window.lpExcelLoader)return window.lpExcelLoader;
    window.lpExcelLoader=new Promise((resolve,reject)=>{
      const script=document.createElement('script');
      script.src='https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js';
      script.onload=()=>window.XLSX?resolve(window.XLSX):reject(new Error('Excelライブラリを読み込めません'));
      script.onerror=()=>reject(new Error('Excelライブラリの読み込みに失敗しました'));
      document.head.append(script);
    }).catch(e=>{window.lpExcelLoader=null;throw e;});
    return window.lpExcelLoader;
  }

  async function lotteryTrackerExportExcel(){
    const button=$('lpTrackExportExcel');
    if(!authUser || !supabaseClient){
      alert('Excel出力にはDiscordログインが必要です。');return;
    }
    if(button?.disabled)return;
    const uid=authUser.id;
    if(button){button.disabled=true;button.textContent='Excel作成中…';}
    try{
      await refreshLotteryTrackerForAccount(true);
      await lpPrivateAccountsRefresh(true);
      if(authUser?.id!==uid)throw Error('ログインユーザーが切り替わりました');
      const XLSX=await lpExportExcelLibrary();
      if(authUser?.id!==uid)throw Error('ログインユーザーが切り替わりました');
      const records=[...lotteryTrackRecords.values()]
        .filter(r=>r&&r.status!=='not_applied').sort(lotteryTrackSort);
      if(!records.length){alert('出力できる抽選管理記録がありません。');return;}
      const profiles=lpPrivateAccountRows();
      const profileIds=profiles.map(p=>p.id);
      for(const r of records)for(const a of (r.account_entries||[]))
        if(a.account_id&&!profileIds.includes(a.account_id))profileIds.push(a.account_id);
      // Account columns are generated dynamically, including archived accounts in past entries.
      const names=profileIds.map((id,i)=>lpPrivateAccounts.get(id)?.label||'旧アカウント'+(i+1));
      const headers=['抽選名','店舗名','地域','抽選受付開始日時','抽選受付終了日時',
        '抽選結果発表時','受け取り開始日時','受け取り終了日時','備考(メモ)',
        ...(names.length?names:['応募アカウント'])];
      const rows=[new Array(headers.length).fill(''),headers];
      rows[0][9]='当選状況';
      const clean=v=>{const t=String(v??'');return /^[=+@\t\r-]/.test(t)?'＇'+t:t;};
      const date=v=>v?lotteryJapaneseDate(v)||String(v):'';
      for(const r of records){
        const item=lotteryItems.find(x=>x.url===r.event_url)||
          lotteryBaseItems.find(x=>x.url===r.event_url)||{};
        const schedule=lotteryTrackerSchedule(r,item);
        const assigned=Array.isArray(r.account_entries)?r.account_entries:[];
        const choices=lpTrackerCandidateStores(r.event_url);
        let stores=lpTrackerChosenStores(r);
        if(!stores.length){
          const fallback={name:item.store_name||lotteryTrackStoreLabel(r.event_url),
            prefecture:item.prefecture||''};
          stores=choices.length?choices:[
            globalThis.window?.TorecaStoreAliases?.resolve?.(fallback)||fallback
          ];
        }
        for(const store of stores){
          const relevant=assigned.filter(a=>{
            if(!a.store_name)return true;
            const raw={name:a.store_name,prefecture:a.store_prefecture||''};
            const canonical=globalThis.window?.TorecaStoreAliases?.resolve?.(raw)||raw;
            return canonical.name===store.name&&canonical.prefecture===(store.prefecture||'');
          });
          const namesRow=profileIds.map(id=>{
            const group=relevant.filter(a=>a.account_id===id);
            if(!group.length)return '';
            const won=group.reduce((n,a)=>n+Number(a.won_count||0),0);
            const lost=group.reduce((n,a)=>n+Number(a.lost_count||0),0);
            const total=group.reduce((n,a)=>n+Number(a.application_count||0),0);
            const received=group.reduce((n,a)=>n+Number(a.received_count||0),0);
            if(won && lost)return '当選'+won+'口（受取済'+received+'口）／落選'+lost+'口';
            if(won)return received===won?'受取済':received?'当選'+won+'口（受取済'+received+'口）':'当選';
            if(lost)return '落選';
            return total?'応募済み':'';
          });
          const notes=[r.note||'',
            assigned.length?'':'応募 '+r.application_count+'口／当選 '+r.won_count+'口／落選 '+r.lost_count+'口']
            .filter(Boolean).join(' ／ ');
          rows.push([
            clean(lotteryTrackItemName(r.event_url)),clean(store.name||''),clean(store.prefecture||item.prefecture||''),
            date(item.application_start_at),date(item.application_end_at),
            lotteryScheduleText(schedule.result_announcement_date,schedule.result_announcement_time) ||
              date(item.result_announcement_at||item.result_at||item.announcement_at),
            lotteryScheduleText(schedule.pickup_start,schedule.pickup_start_time) || date(item.pickup_start),
            lotteryScheduleText(schedule.pickup_end,schedule.pickup_end_time) || date(item.pickup_end),
            clean(notes),...(namesRow.length?namesRow:[''])
          ]);
        }
      }
      const ws=XLSX.utils.aoa_to_sheet(rows);
      const last=XLSX.utils.encode_col(headers.length-1);
      ws['!merges']=[{s:{r:0,c:9},e:{r:0,c:headers.length-1}}];
      ws['!cols']=headers.map((_,i)=>({wch:i===0?40:i===1?31:i===2?13:i===8?52:i>=9?19:23}));
      ws['!rows']=[{hpt:24},{hpt:32}];
      ws['!autofilter']={ref:'A2:'+last+rows.length};
      for(let i=2;i<rows.length;i++){
        for(let j=0;j<headers.length;j++){
          const cell=ws[XLSX.utils.encode_cell({r:i,c:j})];
          if(cell&&typeof cell.v==='string'&&cell.v.length>32767)cell.v=cell.v.slice(0,32767);
        }
      }
      const wb=XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb,ws,'自分の抽選管理');
      const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo',
        year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
      XLSX.writeFile(wb,'トレカレーダー_抽選管理_'+day+'.xlsx',{compression:true});
    }catch(error){
      console.error('Private tracker Excel export failed',error);
      alert('Excel出力に失敗しました：'+(error?.message||'不明なエラー'));
    }finally{
      if(button){button.disabled=false;button.textContent='📥 Excel出力';}
    }
  }

  function lotteryTrackerActionsHtml(item, officialAction = '') {
    const record=lotteryTrackRecord(item.url);
    const applied=record && record.status!=='not_applied';
    const show=record?LP_TRACK_LABELS[record.status]:'未応募';
    const onsite=lotteryOnsiteSummary(item.url).state==='required' ? (record?.onsite_done?'現地対応済み':'現地対応待ち') : '';
    const warning=lotteryTrackPickupMessage(record && {...record,...lotteryTrackerSchedule(record,item)});
    const css=warning.startsWith('⚠')?'lp-track-overdue':'';
    return `<div class="lp-track-actions" aria-label="自分の応募管理">
      ${record?`<div class="lp-track-state"><span class="lp-track-pill">${escape(show)}${onsite?' ／ '+escape(onsite):''}</span></div>`:''}
      <div class="lp-track-action-buttons${officialAction?' lp-has-official':''}">
        ${officialAction}
        <button type="button" data-lp-track="apply" data-url="${escape(item.url)}" aria-label="${applied?'応募状況を確認':'応募済みにする'}"><span class="lp-action-full">${applied?'✅ 応募状況を確認':'☐ 応募済みにする'}</span><span class="lp-action-short" aria-hidden="true">${applied?'✅ 応募確認':'☐ 応募済'}</span></button>
        <button type="button" data-lp-track="edit" data-url="${escape(item.url)}" aria-label="個別管理"><span class="lp-action-full">⚙ 個別管理</span><span class="lp-action-short" aria-hidden="true">⚙ 個別管理</span></button>
        <button type="button" data-lp-results-show="${escape(item.url)}" aria-label="この抽選の匿名集計を見る"><span class="lp-action-full">🏆 匿名集計を見る</span><span class="lp-action-short" aria-hidden="true">🏆 匿名集計</span></button>
      </div>
    </div>${warning?`<p class="lp-track-note ${css}">${escape(warning)}</p>`:''}`;
  }

  function lotteryTrackerHandleClick(event) {
    const button=event.target.closest('button[data-lp-track]');
    if(!button || !event.currentTarget.contains(button))return;
    const url=button.dataset.url;
    if(!safeLotteryUrl(url))return;
    if(!authUser||!supabaseClient){
      alert('抽選の個人管理にはDiscordログインが必要です。画面上部の「ログイン」ボタンでログインしてください。');
      switchTab('group');return;
    }
    if(button.dataset.lpTrack==='apply'){
      const old=lotteryTrackRecord(url);
      if(old?.status && old.status!=='not_applied'){
        lotteryTrackerOpenEditor(url);return;
      }
      lotteryTrackerSave(url,{...old,status:'applied',
        application_count:1,won_count:0,lost_count:0});
    }else if(button.dataset.lpTrack==='edit') lotteryTrackerOpenEditor(url);
  }

  function lotteryReturnContext(url,fromReturn=false){
    const item=lotteryItems.find(row=>row.url===url);
    const record=lotteryTrackRecord(url);
    const stores=lpTrackerCandidateStores(url);
    const registered=Number(record?.application_count)>0||
      ['applied','won','lost','received'].includes(record?.status);
    return {
      ready:!!item,
      eligible:!!item&&safeLotteryUrl(url)&&!item.manual_card_hidden&&!item.app_lottery_hidden&&
        (['open','unknown'].includes(lotteryState(item))||
          (fromReturn&&lotteryState(item)==='closed')),
      registered,title:lotteryTrackItemName(url),
      storeLabel:stores.length?stores.map(store=>store.name+
        (store.prefecture?'（'+store.prefecture+'）':'')).join('\n'):lotteryTrackStoreLabel(url),
      productName:String(item?.product_name||'').trim(),
      needsEditor:!!lpPrivateAccountDefault()&&stores.length>1
    };
  }

  async function lotteryReturnPrepare(owner){
    if(!owner||authUser?.id!==owner||discordRoleAuthPending)return false;
    if(lotteryLoading)await lotteryLoading;
    else if(!lotteryItems.length)await loadLotteryEvents();
    await refreshLotteryTrackerForAccount(true);
    return authUser?.id===owner&&!discordRoleAuthPending&&
      lotteryTrackUserId===owner&&!lotteryTrackError&&lpPrivateAccountReady&&lpPrivateAccountUser===owner;
  }

  async function lotteryReturnRegister(url,owner){
    if(authUser?.id!==owner||discordRoleAuthPending||lotteryTrackSaving)return false;
    const context=lotteryReturnContext(url,true);
    if(context.registered)return true;
    if(!context.eligible)return false;
    const values={...lotteryTrackRecord(url),status:'applied',
      application_count:1,won_count:0,lost_count:0};
    // Without a store choice, keep one unassigned ticket instead of forcing
    // the editor or choosing a branch on the person's behalf.
    if(context.needsEditor)values.account_entries=[];
    // Single-store applications still use the person's default account.
    else if(!values.account_entries?.length)delete values.account_entries;
    await lotteryTrackerSave(url,values);
    return authUser?.id===owner&&lotteryReturnContext(url).registered;
  }

  function lotteryPickupPeriodReversed(schedule) {
    return schedule.pickup_start && schedule.pickup_end &&
      (schedule.pickup_start>schedule.pickup_end ||
        (schedule.pickup_start===schedule.pickup_end && schedule.pickup_start_time &&
          schedule.pickup_end_time && schedule.pickup_start_time>schedule.pickup_end_time));
  }

  function lotteryTrackerSchedule(record,item) {
    const saved=lotteryTrackAnnouncement(record);
    const official=lotteryOfficialSchedule(item||{});
    const pickup={
      pickup_start:record.pickup_start||'',pickup_end:record.pickup_end||'',
      pickup_start_time:record.pickup_start?record.pickup_start_time||'':'',
      pickup_end_time:record.pickup_end?record.pickup_end_time||'':''
    };
    const filled={
      pickup_start:pickup.pickup_start||official.pickup_start||'',
      pickup_start_time:pickup.pickup_start?pickup.pickup_start_time:official.pickup_start_time||'',
      pickup_end:pickup.pickup_end||official.pickup_end||'',
      pickup_end_time:pickup.pickup_end?pickup.pickup_end_time:official.pickup_end_time||''
    };
    return {
      result_announcement_date:saved.result_announcement_date||official.result_announcement_date||'',
      result_announcement_time:saved.result_announcement_date ?
        saved.result_announcement_time : official.result_announcement_time||'',
      ...(lotteryPickupPeriodReversed(filled)?pickup:filled)
    };
  }

  function lotteryTrackerScheduleOverrides(values, initial, record) {
    const overrides={};
    for(const [date,time] of [['result_announcement_date','result_announcement_time'],
      ['pickup_start','pickup_start_time'],['pickup_end','pickup_end_time']]){
      // Preserve inheritance when the user only changes an outcome or note.
      const source=values[date]===initial[date] && values[time]===initial[time] ? record : values;
      overrides[date]=source?.[date]||'';
      overrides[time]=source?.[time]||'';
    }
    return overrides;
  }

  function lotteryTrackerDefaults(url) {
    const record=lotteryTrackRecord(url) || {
      event_url:url,status:'not_applied',onsite_required:false,onsite_done:false,
      application_count:0,won_count:0,lost_count:0,note:'',updated_at:''
    };
    const item=lotteryItems.find(x=>x.url===url);
    return {...record,...lotteryTrackerSchedule(record,item)};
  }

  // v21.36: Open dialogs with their headings focused, never their first select.
  function showLotteryEditorDialog(dialog) {
    if (typeof dialog.showModal !== 'function') return false;
    dialog.showModal();
    const heading = dialog.querySelector('[data-dialog-title-focus]');
    if (heading) {
      try { heading.focus({preventScroll:true}); }
      catch (_) { heading.focus(); }
    }
    return true;
  }

  function lpTrackerAccountInput(name,value){
    return '<label>'+({application_count:'応募口数',won_count:'当選口数',lost_count:'落選口数'}[name]||'口数')+
      '<input type="number" data-lp-account-count="'+name+'" min="0" max="9999" '+
      'step="1" inputmode="numeric" required value="'+Number(value||0)+'"></label>';
  }

  // One application ticket per selected personal account.
  // Previously entered aggregate tickets remain in "未割当" until assigned.
  // Exact store candidates from this lottery's effective catalog entry.
  // A one-store event always uses the card's store; multiple stores are selected.
  // Store choices remain private, including newly entered store names.
  function lpTrackerCandidateStores(url){
    if(!url)return [];
    const item=lotteryItems.find(x=>x?.url===url)||
      lotteryBaseItems.find(x=>x?.url===url);
    if(!item)return [];
    const stores=lotteryStoreEntries(item);
    return [...new Map(stores.filter(x=>String(x?.name||'').trim())
      .map(x=>{
        const name=String(x.name).trim().slice(0,200);
        const prefecture=String(x.prefecture||'').trim().slice(0,80);
        return [name+'\\u001f'+prefecture,{name,prefecture}];
      })).values()];
  }

  function lpTrackerStoreControl(entry,stores=[],manualStore=false){
    if(stores.length===1){
      const store=stores[0];
      return '<div class="lp-track-account-store"><span>🏬 応募店舗</span>'+
        '<p class="lp-track-store-choice" data-lp-store-fixed><strong>'+escape(store.name)+
        '</strong>'+(store.prefecture?'（'+escape(store.prefecture)+'）':'')+'</p>'+
        '<small>抽選カードの店舗で固定</small></div>';
    }
    if(stores.length>1){
      const saved=globalThis.window?.TorecaStoreAliases?.resolve?.(
        entry?.store_name,entry?.store_prefecture)||{
          name:entry?.store_name||'',prefecture:entry?.store_prefecture||''};
      const selected=stores.findIndex(store=>store.name===saved.name&&store.prefecture===saved.prefecture);
      return '<div class="lp-track-account-store"><label>🏬 応募店舗'+
        '<select data-lp-account-store required><option value=""'+(selected<0?' selected':'')+'>店舗を選択してください</option>'+
        stores.map((store,index)=>'<option value="'+index+'"'+(index===selected?' selected':'')+'>'+
          escape(store.name+(store.prefecture?'（'+store.prefecture+'）':''))+'</option>').join('')+
        '</select></label><p class="lp-track-store-choice" data-lp-account-store-area>'+
        escape(selected>=0?'📍 地域：'+(stores[selected].prefecture||'未確認'):
          saved.name?'以前の応募店舗：'+saved.name+'。登録されている対象店舗から選び直してください。':'この抽選に登録された対象店舗から選択してください。')+'</p></div>';
    }
    const saved=String(entry?.store_name||'').trim();
    const original=saved
      ?{name:saved,prefecture:String(entry?.store_prefecture||'').trim()}
      :!manualStore&&stores.length===1?stores[0]:{name:'',prefecture:''};
    const canonical=globalThis.window?.TorecaStoreAliases?.resolve?.(original)||original;
    return '<div class="lp-track-account-store lp-track-manual-store">'+
      '<label>🏬 応募店舗名<input type="text" data-lp-manual-store-name maxlength="200"'+
        (manualStore||stores.length?' required':'')+' autocomplete="off" placeholder="店舗名を入力" value="'+escape(canonical.name)+'"></label>'+
      '<label>📍 地域（都道府県）<input type="text" data-lp-manual-store-pref maxlength="80"'+
        (manualStore?' required':'')+' autocomplete="off" placeholder="例：栃木県" value="'+escape(canonical.prefecture)+'"></label></div>';
  }

  function lpTrackerRecordStore(url,record){
    const choices=lpTrackerCandidateStores(url);
    if(choices.length===1)return choices[0];
    const store={name:String(record?.store_name||'').trim().slice(0,200),
      prefecture:String(record?.store_prefecture||'').trim().slice(0,80)};
    return globalThis.window?.TorecaStoreAliases?.resolve?.(store)||store;
  }

  function lpTrackerChosenStores(record){
    const assigned=(record?.account_entries||[]).filter(row=>Number(row.application_count)>0);
    const fallback=lpTrackerRecordStore(record.event_url,record);
    const selected=assigned.map(row=>lpTrackerRecordStore(record.event_url,
      row.store_name?row:record));
    if(!assigned.length||Number(record.application_count)>assigned.reduce((sum,row)=>sum+Number(row.application_count),0))
      selected.push(fallback);
    return [...new Map(selected.filter(store=>store.name)
      .map(store=>[store.name+'|'+store.prefecture,store])).values()];
  }

  function lpTrackerRecordStoreMarkup(data){
    return '<fieldset class="lp-track-account-block lp-track-record-store" id="lpTrackRecordStore">'+
      '<legend>応募店舗（アカウント登録不要）</legend>'+
      lpTrackerStoreControl(data,lpTrackerCandidateStores(data.event_url),!!lpAppEventId(data.event_url))
        .replaceAll('data-lp-account-store','data-lp-record-store')+
      '<p class="lp-tracker-intro">アカウントを指定しない応募分の店舗を保存します。</p></fieldset>';
  }

  function lpTrackerRecordStoreBind(form,url){
    const root=form.querySelector('#lpTrackRecordStore');
    const choices=lpTrackerCandidateStores(url);
    const count=()=>Math.max(0,Number(form.elements.application_count.value)-
      form.querySelectorAll('[data-lp-account-row]').length);
    const update=()=>{
      root.hidden=form.querySelectorAll('[data-lp-account-row]').length>0&&count()===0;
      root.querySelectorAll('input,select').forEach(input=>{
        input.disabled=root.hidden;
        input.required=!root.hidden&&count()>0&&(choices.length>1||!!lpAppEventId(url));
      });
      const selection=root.querySelector('[data-lp-record-store]');
      const area=root.querySelector('[data-lp-record-store-area]');
      if(selection&&area){
        const store=/^\d+$/.test(selection.value)?choices[Number(selection.value)]:null;
        area.textContent=store?'📍 地域：'+(store.prefecture||'未確認'):
          'この抽選に登録された対象店舗から選択してください。';
      }
    };
    form.addEventListener('input',update);
    form.addEventListener('change',update);
    form.addEventListener('click',update);
    update();
    return {collect(){
      if(root.hidden)return {};
      let chosen=choices.length===1?choices[0]:null;
      if(choices.length>1){
        const value=root.querySelector('[data-lp-record-store]')?.value||'';
        chosen=/^\d+$/.test(value)?choices[Number(value)]:null;
        if(!chosen&&count()>0)throw Error('応募店舗を選択してください。');
      }else if(!choices.length){
        const name=root.querySelector('[data-lp-manual-store-name]')?.value.trim()||'';
        const prefecture=root.querySelector('[data-lp-manual-store-pref]')?.value.trim()||'';
        if(lpAppEventId(url)&&count()>0&&(!name||!prefecture))
          throw Error('店舗名と地域を両方入力してください。');
        if(name)chosen=lpTrackerCanonicalStore({name,prefecture});
      }
      return {store_name:String(chosen?.name||'').slice(0,200),
        store_prefecture:String(chosen?.prefecture||'').slice(0,80)};
    }};
  }

  function lpTrackerAccountRowHtml(entry,usedIds=[],stores=[],manualStore=false){
    const current=String(entry?.account_id||'');
    const options=lpPrivateAccountRows().filter(profile=>
      (!profile.is_archived&&!usedIds.includes(profile.id))||profile.id===current)
      .map(profile=>'<option value="'+escape(profile.id)+'" '+
        (profile.id===current?'selected':'')+'>'+
        escape(profile.label+(profile.is_archived?'（非表示）':''))+'</option>').join('');
    if(!options)return '';
    const outcome=Number(entry?.received_count)>0?'received':
      Number(entry?.won_count)>0?'won':
      Number(entry?.lost_count)>0?'lost':'pending';
    return '<div class="lp-track-account-row" data-lp-account-row>'+
      '<div class="lp-track-account-top"><label>応募アカウント'+
      '<select data-lp-account-id required>'+options+'</select></label>'+
      '<button type="button" data-lp-account-remove>削除</button></div>'+
      '<p class="lp-track-one-ticket">🎟️ 応募 1口（自動登録）</p>'+
      lpTrackerStoreControl(entry,stores,manualStore)+
      '<fieldset class="lp-track-account-result lp-track-outcome-checks"><legend>抽選結果</legend>'+
      [['pending','結果待ち'],['won','当選'],['lost','落選'],['received','受け取り済み']].map(([key,label])=>
        '<label class="lp-track-outcome-choice"><input type="checkbox" data-lp-account-outcome value="'+key+'"'+
        (outcome===key?' checked':'')+'><span>'+label+'</span></label>').join('')+
      '</fieldset></div>';
  }

  function lpTrackerPrivateMarkup(data){
    if(!lpPrivateAccountRows().length)
      return '<div class="lp-track-account-intro">'+
        '🔒 アカウント別に管理するには、最初に応募アカウントを登録してください。'+
        '<button type="button" id="lpTrackOpenPrivateAccounts">アカウントを登録</button></div>';
    const assigned=Array.isArray(data.account_entries)?data.account_entries:
      [];
    const active=assigned.filter(entry=>Number(entry?.application_count)>0);
    const stores=lpTrackerCandidateStores(data.event_url);
    const manualStore=!!lpAppEventId(data.event_url)&&!(typeof lotteryItems!=='undefined'&&
      lotteryItems.some(item=>item?.url===data.event_url&&item.manual_registration_method==='in_store'));
    const sum=key=>active.reduce((total,row)=>total+Number(row[key]||0),0);
    const remaining={
      application_count:Math.max(0,Number(data.application_count||0)-sum('application_count')),
      won_count:Math.max(0,Number(data.won_count||0)-sum('won_count')),
      lost_count:Math.max(0,Number(data.lost_count||0)-sum('lost_count'))
    };
    const unassignedEmpty=['application_count','won_count','lost_count']
      .every(key=>remaining[key]===0);
    return '<fieldset class="lp-track-account-block" id="lpTrackPrivateAccounts">'+
      '<legend>🔒 アカウント別の応募口数（本人のみ）</legend>'+
      '<p class="lp-tracker-intro">1アカウントにつき応募1口。'+
      'アカウント追加で口数を自動計算し、結果待ち・当選・落選だけを管理します。'+
      '過去の未割当口数は、追加した分だけ自動で減ります。</p>'+
      '<div class="lp-track-unassigned" id="lpTrackUnassigned"'+
      (unassignedEmpty?' hidden':'')+'><strong>未割当（以前の記録）</strong>'+
      '<div class="lp-track-account-grid">'+
      ['application_count','won_count','lost_count'].map(key=>
        lpTrackerAccountInput(key,remaining[key])).join('')+'</div></div>'+
      '<div id="lpTrackAccountRows">'+active.map(row=>
        lpTrackerAccountRowHtml(row,active.filter(x=>x.account_id!==row.account_id)
           .map(x=>x.account_id),stores,manualStore)).join('')+'</div>'+
      '<div class="lp-track-account-buttons">'+
      '<button type="button" id="lpTrackAccountAdd">➕ 応募アカウントを追加（1口）</button>'+
      '<button type="button" id="lpTrackOpenPrivateAccounts">アカウントを管理</button>'+
      '</div><p class="lp-tracker-intro">誤って登録した場合は各アカウントの「削除」で'+
      'その1口を取り消します。識別名は他ユーザーに公開しません。</p>'+
      '</fieldset>';
  }

  // An account is always a single ticket. Prefer moving a pending legacy
  // ticket; if only a decided ticket remains, its result travels with it.
  // Never fabricate additional results or change a different profile.
  function lpTrackerAllocateOne(legacy){
    const result={...legacy};
    const applications=Number(result.application_count);
    const won=Number(result.won_count);
    const lost=Number(result.lost_count);
    if(![applications,won,lost].every(Number.isSafeInteger)||
       applications<0||won<0||lost<0||won+lost>applications)
      return null;
    if(!applications)return {remaining:result,outcome:'pending'};
    result.application_count=applications-1;
    if(applications>won+lost)
      return {remaining:result,outcome:'pending'};
    if(won>0){result.won_count=won-1;
      return {remaining:result,outcome:'won'};
    }
    result.lost_count=lost-1;
    return {remaining:result,outcome:'lost'};
  }

  function lpTrackerPrivateBind(form,updateQuantityHint,url,data){
    const root=$('lpTrackPrivateAccounts');
    if(!root)return null;
    const keys=['application_count','won_count','lost_count'];
    const holder=$('lpTrackAccountRows'),unassigned=$('lpTrackUnassigned');
    const stores=lpTrackerCandidateStores(url);
    const manualStore=!!lpAppEventId(url)&&!(typeof lotteryItems!=='undefined'&&
      lotteryItems.some(item=>item?.url===url&&item.manual_registration_method==='in_store'));
    const previousByAccount=new Map((data?.account_entries||[])
      .map(entry=>[entry.account_id,entry]));
    const getLegacy=key=>Number(unassigned.querySelector(
      '[data-lp-account-count="'+key+'"]')?.value||0);
    const setLegacy=(key,value)=>{
      unassigned.querySelector('[data-lp-account-count="'+key+'"]').value=String(value);
    };
    const rows=()=>[...holder.querySelectorAll('[data-lp-account-row]')];
    const rowOutcome=row=>row.querySelector('[data-lp-account-outcome]:checked')?.value||'pending';
    const summarise=()=>{
      const records=rows(),won=records.filter(r=>['won','received'].includes(rowOutcome(r))).length;
      const lost=records.filter(r=>rowOutcome(r)==='lost').length;
      form.elements.application_count.value=String(getLegacy('application_count')+records.length);
      form.elements.won_count.value=String(getLegacy('won_count')+won);
      form.elements.lost_count.value=String(getLegacy('lost_count')+lost);
      const hasUnassigned=keys.some(key=>getLegacy(key)!==0);
      unassigned.hidden=!hasUnassigned||records.length===0;
      for(const key of keys)form.elements[key].readOnly=records.length>0;
      const status=form.elements.status;
      if(status){
        const total=Number(form.elements.application_count.value);
        const w=Number(form.elements.won_count.value);
        const l=Number(form.elements.lost_count.value);
        const allWonReceived=w>0&&((records.length===0&&status.value==='received')||
          getLegacy('won_count')===0&&records.filter(r=>['won','received'].includes(rowOutcome(r))).every(r=>rowOutcome(r)==='received'));
        status.value=total===0?'not_applied':allWonReceived?'received':w>0?'won':l===total?'lost':'applied';
      }
      updateQuantityHint();
    };
    const syncUnassigned=()=>{
      if(rows().length)return;
      for(const key of keys)setLegacy(key,Number(form.elements[key].value));
      summarise();
    };
    const addOne=()=>{
      const selectedIds=rows().map(row=>row.querySelector('[data-lp-account-id]').value);
      const profile=lpPrivateAccountRows().filter(x=>!x.is_archived&&!selectedIds.includes(x.id))
        .sort((a,b)=>Number(b.is_default)-Number(a.is_default))[0];
      if(!profile)return false;
      const old=Object.fromEntries(keys.map(key=>[key,getLegacy(key)]));
      const transfer=lpTrackerAllocateOne(old);
      if(!transfer)return false;
      const entry={account_id:profile.id,application_count:1,
        won_count:Number(transfer.outcome==='won'),received_count:0,
        lost_count:Number(transfer.outcome==='lost')};
      const selected=form.querySelector?.('[data-lp-record-store]')?.value;
      const selectedStore=/^\d+$/.test(selected||'')?stores[Number(selected)]:null;
      if(selectedStore){entry.store_name=selectedStore.name;entry.store_prefecture=selectedStore.prefecture;}
      const html=lpTrackerAccountRowHtml(entry,selectedIds,stores,manualStore);
      if(!html)return false;
      holder.insertAdjacentHTML('beforeend',html);
      for(const key of keys)setLegacy(key,transfer.remaining[key]);
      summarise();
      return true;
    };
    root.addEventListener('input',e=>{
      if(e.target.closest('#lpTrackUnassigned')&&
         e.target.matches('[data-lp-account-count]'))summarise();
    });
    root.addEventListener('change',e=>{
      if(e.target.matches('[data-lp-account-outcome]')){
        if(e.target.checked){
          e.target.closest('[data-lp-account-row]').querySelectorAll('[data-lp-account-outcome]').forEach(input=>{
            if(input!==e.target)input.checked=false;
          });
        }else{
          const pending=e.target.closest('[data-lp-account-row]').querySelector('[data-lp-account-outcome][value="pending"]');
          if(pending)pending.checked=true;
        }
        summarise();
      }else if(e.target.matches('[data-lp-account-store]')){
        const selected=String(e.target.value);
        const store=/^\d+$/.test(selected)?stores[Number(selected)]:null;
        const area=e.target.closest('.lp-track-account-store')?.querySelector('[data-lp-account-store-area]');
        if(area)area.textContent=store?'📍 地域：'+(store.prefecture||'未確認'):'この抽選に登録された対象店舗から選択してください。';
      }else if(e.target.matches('[data-lp-account-id]'))summarise();
    });
    root.addEventListener('click',e=>{
      const remove=e.target.closest('[data-lp-account-remove]');
      if(remove){
        const row=remove.closest('[data-lp-account-row]');
        if(!row)return;
        if(!confirm('この抽選の応募アカウントを削除し、応募1口とその結果を取り消しますか？'))return;
        // Misregistered application: remove the ticket; don't return it
        // to historical "未割当".
        row.remove();summarise();return;
      }
      if(e.target.closest('#lpTrackAccountAdd')){
        if(!addOne())$('lpTrackEditorMessage').textContent=
          '未使用の応募アカウントがありません。先にアカウントを登録してください。';
        else $('lpTrackEditorMessage').textContent='';
      }
    });
    summarise();
    return {
      hasAccounts(){return rows().length>0;},
      syncUnassigned,
      adjustStatus(status){
        // Global status is a summary, not a second route to change counts.
        // Marking a won entry "received" is the only independent action.
        if(status==='received'&&Number(form.elements.won_count.value)>0)return;
        summarise();
        if(status==='won'||status==='lost')
          $('lpTrackEditorMessage').textContent=
            '当選・落選は各応募アカウントの抽選結果から選択してください。';
        else if(status==='not_applied'&&Number(form.elements.application_count.value)>0)
          $('lpTrackEditorMessage').textContent=
            '応募を取り消す場合は各アカウントの「削除」を使用してください。';
      },
      collect(){
        const legacy=Object.fromEntries(keys.map(key=>[key,getLegacy(key)]));
        if(!keys.every(key=>Number.isSafeInteger(legacy[key])&&
            legacy[key]>=0&&legacy[key]<=9999)||
           legacy.won_count+legacy.lost_count>legacy.application_count)
          throw Error('未割当の口数が不正です。');
        const seen=new Set(),entries=[];
        for(const row of rows()){
          const id=row.querySelector('[data-lp-account-id]')?.value;
          if(!id||seen.has(id)||!lpPrivateAccounts.has(id))
            throw Error('応募アカウントの重複または不正な選択があります。');
          seen.add(id);
          const outcome=rowOutcome(row);
          if(!['pending','won','lost','received'].includes(outcome))
            throw Error('抽選結果を確認してください。');
          const entry={account_id:id,application_count:1,
            won_count:Number(outcome==='won'||outcome==='received'),
            lost_count:Number(outcome==='lost'),received_count:Number(outcome==='received')};
          let chosen=null;
          const nameInput=row.querySelector('[data-lp-manual-store-name]');
          if(stores.length>1){
            const selection=row.querySelector('[data-lp-account-store]')?.value||'';
            if(/^\d+$/.test(selection))chosen=stores[Number(selection)]||null;
            if(!chosen)throw Error('各応募アカウントの応募店舗を選択してください。');
          }else if(stores.length===1){
            chosen=stores[0];
          }else if(nameInput){
            const name=nameInput.value.trim();
            const prefecture=row.querySelector('[data-lp-manual-store-pref]')?.value.trim()||'';
            if(manualStore&&(!name||!prefecture))
              throw Error('アプリ抽選は店舗名と地域を両方入力してください。');
            if(stores.length&&!name)throw Error('各応募アカウントの応募店舗を選択・入力してください。');
            if(name)chosen=lpTrackerCanonicalStore({name,prefecture});
          }else{
            const previous=previousByAccount.get(id);
            if(previous?.store_name)chosen={
              name:previous.store_name,prefecture:previous.store_prefecture||''};
          }
          if(chosen?.name){
            entry.store_name=String(chosen.name).trim().slice(0,200);
            entry.store_prefecture=String(chosen.prefecture||'').trim().slice(0,80);
          }
          entries.push(entry);
        }
        const total={
          application_count:legacy.application_count+entries.length,
          won_count:legacy.won_count+entries.filter(x=>x.won_count===1).length,
          lost_count:legacy.lost_count+entries.filter(x=>x.lost_count===1).length
        };
        if(!keys.every(key=>total[key]<=9999)||
           total.won_count+total.lost_count>total.application_count)
          throw Error('応募口数の合計が不正です。');
        return {account_entries:entries,...total};
      }
    };
  }

  // Resize saved and newly typed notes to reveal the entire text, including
  // wrapped lines on small iPhones, without a second textarea scrollbar.
  function lpTrackerExpandMemo(memo){
    if(!memo)return;
    memo.style.height='auto';
    const contentHeight=Number(memo.scrollHeight);
    if(Number.isFinite(contentHeight)&&contentHeight>0)
      memo.style.height=Math.ceil(contentHeight+2)+'px';
  }

  async function lotteryTrackerOpenEditor(url) {
    if(!authUser || !safeLotteryUrl(url))return;
    if(!lpPrivateAccountReady||lpPrivateAccountUser!==authUser.id){
      try{if(!await lpPrivateAccountsRefresh(true))return;}
      catch(error){
        alert('応募アカウント情報を確認できませんでした：'+String(error?.message||error));
        return;
      }
    }
    const data=lotteryTrackerDefaults(url);
    const dlg=$('lpTrackerEditor');
    if(!dlg)return;
    $('lpTrackerEditorBody').innerHTML=`<p class="lp-tracker-intro">${escape(lotteryTrackItemName(url))}</p>
      <form id="lpTrackerForm">
      <label>応募・当選状況
        <select name="status">${LP_TRACK_STATUSES.map(k=>`<option value="${k}" ${data.status===k?'selected':''}>${escape(LP_TRACK_LABELS[k])}</option>`).join('')}</select>
      </label>
      <fieldset class="lp-track-quantities"><legend>🎟️ 抽選の口数</legend>
        <div class="lp-track-quantity-grid">
          <label>応募口数<input name="application_count" type="number" min="0" max="9999" step="1" inputmode="numeric" required value="${data.application_count}"></label>
          <label>当選口数<input name="won_count" type="number" min="0" max="9999" step="1" inputmode="numeric" required value="${data.won_count}"></label>
          <label>落選口数<input name="lost_count" type="number" min="0" max="9999" step="1" inputmode="numeric" required value="${data.lost_count}"></label>
        </div>
        <p class="lp-tracker-intro" id="lpTrackQuantityInfo" role="status" aria-live="polite"></p>
      </fieldset>
      ${lpTrackerRecordStoreMarkup(data)}
      ${lpTrackerPrivateMarkup(data)}
      <p class="lp-tracker-intro">現地対応の必要性・内容は各イベントの「みんなの現地対応情報」から共有できます。この画面で記録するのは自分の完了状況だけです。</p>
      <label class="lp-check-line"><input type="checkbox" name="onsite_done" ${data.onsite_done?'checked':''}>自分の現地対応を完了した</label>
      <label>抽選発表日<input type="date" name="result_announcement_date" value="${escape(data.result_announcement_date)}"></label>
      <label>発表時刻（任意）<input type="time" name="result_announcement_time" value="${escape(data.result_announcement_time)}"></label>
      <label>購入・受取開始日<input type="date" name="pickup_start" value="${escape(data.pickup_start)}"></label>
      <label>購入・受取開始時刻（任意）<input type="time" name="pickup_start_time" value="${escape(data.pickup_start_time||'')}"></label>
      <label>購入・受取期限日<input type="date" name="pickup_end" value="${escape(data.pickup_end)}"></label>
      <label>購入・受取終了時刻（任意）<input type="time" name="pickup_end_time" value="${escape(data.pickup_end_time||'')}"></label>
      <p class="lp-tracker-intro">抽選カードの日付と時刻を自動入力します。自分で編集した日程を優先します。</p>
      <label>自分用メモ（500文字まで）<textarea name="note" maxlength="500" rows="3" placeholder="例：店頭で本人確認が必要／受取時に身分証を持参">${escape(data.note)}</textarea></label>
      <div class="lp-track-modal-actions"><button type="submit" class="primary">保存</button><button type="button" id="lpTrackEditorClose">閉じる</button>
      ${lotteryTrackRecord(url)?'<button type="button" id="lpTrackEditorDelete">記録を削除</button>':''}</div>
      <p id="lpTrackEditorMessage" role="status" aria-live="polite"></p>
      </form>`;
    const form=$('lpTrackerForm');
    const memo=form.elements.note;
    const resizeMemo=()=>lpTrackerExpandMemo(memo);
    memo.addEventListener('input',resizeMemo);
    // Reflow the note when the iPhone rotates or the visual viewport changes.
    const onTrackerResize=()=>{if(dlg.open)resizeMemo();};
    window.addEventListener('resize',onTrackerResize);
    dlg.addEventListener('close',()=>{
      window.removeEventListener('resize',onTrackerResize);
    },{once:true});
    const updateQuantityHint=()=>{
      const applications=Number(form.elements.application_count.value);
      const won=Number(form.elements.won_count.value);
      const lost=Number(form.elements.lost_count.value);
      const remaining=applications-won-lost;
      $('lpTrackQuantityInfo').textContent=Number.isInteger(remaining)&&remaining>=0
        ?'結果待ち：'+remaining+'口（当選口数＋落選口数は応募口数以下）'
        :'⚠ 当選口数と落選口数の合計が応募口数を超えています。';
    };
    for(const name of ['application_count','won_count','lost_count'])
      form.elements[name].addEventListener('input',updateQuantityHint);
    const privateEditor=lpTrackerPrivateBind(form,updateQuantityHint,url,data);
    for(const name of ['application_count','won_count','lost_count'])
      form.elements[name].addEventListener('input',()=>privateEditor?.syncUnassigned());
    const storeEditor=lpTrackerRecordStoreBind(form,url);
    form.querySelector('#lpTrackOpenPrivateAccounts')?.addEventListener('click',()=>{
      // Close the original dialog before opening the account setup dialog on iOS.
      dlg.close();
      lpPrivateAccountOpen();
    });
    form.elements.status.addEventListener('change',()=>{
      const status=form.elements.status.value;
      if(privateEditor?.hasAccounts()){privateEditor.adjustStatus(status);return;}
      let applications=Number(form.elements.application_count.value)||0;
      let won=Number(form.elements.won_count.value)||0;
      let lost=Number(form.elements.lost_count.value)||0;
      if(status==='not_applied'){applications=0;won=0;lost=0;}
      else{
        applications=Math.max(1,applications);
        if((status==='won'||status==='received')&&won===0)won=1;
        if(status==='lost'&&lost===0)lost=1;
        applications=Math.max(applications,won+lost);
      }
      form.elements.application_count.value=String(Math.min(applications,9999));
      form.elements.won_count.value=String(Math.min(won,9999));
      form.elements.lost_count.value=String(Math.min(lost,9999));
      privateEditor?.syncUnassigned();
      updateQuantityHint();
    });
    updateQuantityHint();
    $('lpTrackEditorClose').addEventListener('click',()=>$('lpTrackStickyClose').click());
    $('lpTrackEditorDelete')?.addEventListener('click',async()=>{
      if(!confirm('この抽選の個人管理記録を削除しますか？'))return;
      await lotteryTrackerDelete(url);
    });
    $('lpTrackerForm').addEventListener('submit',async e=>{
      e.preventDefault();
      const form=e.currentTarget,fd=new FormData(form);
      const status=String(fd.get('status')||'not_applied');
      const completed=fd.get('onsite_done')==='on';
      let accountValues=null,storeValues;
      try{storeValues=storeEditor.collect();}
      catch(error){$('lpTrackEditorMessage').textContent=String(error?.message||error);return;}
      if(privateEditor){
        try{accountValues=privateEditor.collect();}
        catch(error){
          $('lpTrackEditorMessage').textContent=String(error?.message||error);
          return;
        }
      }
      const counts=['application_count','won_count','lost_count']
        .map(name=>accountValues?accountValues[name]:Number(String(fd.get(name)||'')));
      const [applications,won,lost]=counts;
      if(counts.some(n=>!Number.isInteger(n)||n<0||n>9999)||won+lost>applications){
        $('lpTrackEditorMessage').textContent='口数は0〜9999の整数で、当選口数＋落選口数は応募口数以下にしてください。';
        return;
      }
      const normalizedStatus=applications===0?'not_applied':
        status==='received'&&won>0?'received':
        won>0?'won':lost===applications?'lost':'applied';
      const values={status:normalizedStatus,onsite_required:completed,onsite_done:completed,
        application_count:applications,won_count:won,lost_count:lost,
        account_entries:accountValues?.account_entries||[],...storeValues,
        pickup_start:String(fd.get('pickup_start')||''),pickup_end:String(fd.get('pickup_end')||''),
        pickup_start_time:String(fd.get('pickup_start_time')||''),pickup_end_time:String(fd.get('pickup_end_time')||''),
        result_announcement_date:String(fd.get('result_announcement_date')||''),
        result_announcement_time:String(fd.get('result_announcement_time')||''),
        note:String(fd.get('note')||'').trim().slice(0,500)};
      if(values.result_announcement_time&&!values.result_announcement_date){
        $('lpTrackEditorMessage').textContent='発表時刻を記録する場合は発表日を入力してください。';return;
      }
      if(lotteryPickupPeriodReversed(values)){
        $('lpTrackEditorMessage').textContent='受取開始日は受取期限日より前にしてください。';return;
      }
      const overrides=lotteryTrackerScheduleOverrides(values,data,lotteryTrackRecord(url));
      await lotteryTrackerSave(url,{...values,...overrides},true);
    });
    dlg._captureTrackSnapshot?.();
    if (showLotteryEditorDialog(dlg)) {
      const content=$('lpTrackerEditorBody');
      // A newly opened record must start from its title, not from the last
      // record's scroll position. The close button remains fully visible.
      content.scrollTop=0;
      dlg.scrollTop=0;
      resizeMemo();
      requestAnimationFrame(()=>{
        if(!dlg.open)return;
        resizeMemo();
        content.scrollTop=0;
        dlg.scrollTop=0;
      });
    }else{
      window.removeEventListener('resize',onTrackerResize);
      alert('このブラウザでは管理画面を開けません。');
    }
  }

  async function lotteryTrackerSave(url,values,closeOnSuccess=false) {
    if(lotteryTrackSaving || !authUser || !supabaseClient)return;
    if(!safeLotteryUrl(url))return;
    const uid=authUser.id;
    const status=String(values.status||'not_applied');
    if(!LP_TRACK_STATUSES.includes(status))return;
    const completed=values.onsite_done===true;
    const applications=Number(values.application_count??(status==='not_applied'?0:1));
    const won=Number(values.won_count??(status==='won'||status==='received'?1:0));
    const lost=Number(values.lost_count??(status==='lost'?1:0));
    if(![applications,won,lost].every(n=>Number.isInteger(n)&&n>=0&&n<=9999)||won+lost>applications){
      const message='応募口数と当選口数・落選口数を確認してください。';
      if($('lpTrackEditorMessage'))$('lpTrackEditorMessage').textContent=message;
      else alert(message);
      return;
    }
    const canonicalStatus=applications===0?'not_applied':
      status==='received'&&won>0?'received':
      won>0?'won':lost===applications?'lost':'applied';
    const {result_announcement_date,result_announcement_time}=lotteryTrackAnnouncement(values);
    const store=lpTrackerRecordStore(url,'store_name' in values?values:lotteryTrackRecord(url));
    // Keep the legacy timestamp in sync for already-open app sessions.
    const payload={user_id:uid,event_url:url,status:canonicalStatus,onsite_required:completed,
      onsite_done:completed,application_count:applications,won_count:won,lost_count:lost,
      store_name:store.name||'',store_prefecture:store.name?store.prefecture||'':'',
      pickup_start:values.pickup_start||null,pickup_end:values.pickup_end||null,
      pickup_start_time:values.pickup_start?values.pickup_start_time||null:null,
      pickup_end_time:values.pickup_end?values.pickup_end_time||null:null,
      result_announcement_date:result_announcement_date||null,
      result_announcement_time:result_announcement_time||null,
      result_announcement_at:result_announcement_time ?
        result_announcement_date+'T'+result_announcement_time : null,
      note:String(values.note||'').slice(0,500)};
    if(lotteryPickupPeriodReversed(payload))return;
    if(Array.isArray(values.account_entries)){
      // The account editor recalculates summary totals from private entries.
      payload.account_entries=values.account_entries;
    }else{
      // Quick "応募済みにする": use the person's default account only
      // for a brand-new application. Never guess which account owned
      // a historical application record.
      const existing=lotteryTrackRecord(url);
      if(existing?.account_entries?.length){
        payload.account_entries=existing.account_entries;
      }else if(applications>0&&(!existing||existing.application_count===0)){
        if(!lpPrivateAccountReady||lpPrivateAccountUser!==uid){
          try{if(!await lpPrivateAccountsRefresh(true))return;}
          catch(error){
            alert('応募アカウントの確認に失敗しました：'+String(error?.message||error));
            return;
          }
        }
        const chosen=lpPrivateAccountDefault();
        const availableStores=lpTrackerCandidateStores(url);
        if(chosen&&availableStores.length>1){
          // A multi-store event must not silently assign a random store.
          // Open the per-event editor so the user can choose explicitly.
          lotteryTrackerOpenEditor(url);
          return;
        }
        if(chosen)payload.account_entries=[{
          account_id:chosen.id,application_count:applications,
          won_count:won,lost_count:lost,
          ...(availableStores.length===1?{
            store_name:availableStores[0].name,
            store_prefecture:availableStores[0].prefecture
          }:{})
        }];
      }
    }
    if(authUser?.id!==uid)return;
    lotteryTrackSaving=true;
    const message=$('lpTrackEditorMessage');
    if(message)message.textContent='保存中…';
    try{
      const {data,error}=await supabaseClient.from(lotteryTrackTableFor(url)).upsert(payload,{onConflict:'user_id,event_url'})
        .select(LP_TRACK_SELECT).single();
      if(error)throw error;
      if(authUser?.id!==uid)return;
      const parsed=lotteryTrackClean(data);
      if(parsed)lotteryTrackRecords.set(url,parsed);
      lotteryTrackError='';
      renderLotteryTrackerSummary();renderLottery();
      // Recompute peer reminders promptly after saving our own outcome.
      void lpResultsRefresh(true);
      window.TorecaStoreUI?.refresh?.(true);
      if(closeOnSuccess&&$('lpTrackerEditor')?.open)$('lpTrackerEditor').close();
    }catch(error){
      if(authUser?.id===uid){
        const msg='保存できませんでした。SupabaseのSQL設定をご確認ください：'+(error.message||error);
        if(message)message.textContent=msg;
        else alert(msg);
      }
    }finally{lotteryTrackSaving=false;}
  }

  async function lotteryTrackerDelete(url) {
    if(lotteryTrackSaving || !authUser || !supabaseClient)return;
    const uid=authUser.id;
    lotteryTrackSaving=true;
    try{
      const {error}=await supabaseClient.from(lotteryTrackTableFor(url)).delete().eq('user_id',uid).eq('event_url',url);
      if(error)throw error;
      if(authUser?.id!==uid)return;
      lotteryTrackRecords.delete(url);
      $('lpTrackerEditor')?.close();
      renderLotteryTrackerSummary();renderLottery();
      void lpResultsRefresh(true);
      window.TorecaStoreUI?.refresh?.(true);
    }catch(error){
      const msg=$('lpTrackEditorMessage');
      if(msg)msg.textContent='削除できませんでした：'+(error.message||error);
    }finally{lotteryTrackSaving=false;}
  }


  // =====================================================
  // v21.27 shared onsite REQUIREMENT reports vs private completion.
  // Reports are always user-submitted and NOT an official confirmation.
  // Each user can edit ONLY their own report (RLS); conflicts stay visible.
  // =====================================================
  const LP_ONSITE_TABLE = 'lottery_onsite_reports';
  const LP_EXT_ONSITE_TABLE = 'lottery_external_onsite_reports';
  const LP_ONSITE_ARCHIVE_TABLE = 'lottery_onsite_archive';
  const LP_EXT_ONSITE_ARCHIVE_TABLE = 'lottery_external_onsite_archive';
  function lotteryOnsiteTableFor(url){
    return isLivePocketEventUrl(url)?LP_ONSITE_TABLE:LP_EXT_ONSITE_TABLE;
  }
  let lotteryOnsiteArchiveRows=[],lotteryOnsiteArchiveLastFetch=0;
  let lotteryOnsiteHistoryExact=new Map();
  let lotteryOnsiteArchiveFetching=null,lotteryOnsiteArchiveError='';
  let lotteryOnsiteArchiveLimit=40;
  let lotteryOnsiteReports = new Map();
  let lotteryOnsiteFetching = null;
  let lotteryOnsiteSequence = 0;
  let lotteryOnsiteLastFetch = 0;
  let lotteryOnsiteError = '';
  let lotteryOnsiteSaving = false;

  function lotteryOnsiteClean(row) {
    if (!row || !safeLotteryUrl(row.event_url) || typeof row.user_id !== 'string' ||
        !['required','not_required'].includes(row.requirement)) return null;
    return {event_url:row.event_url,user_id:row.user_id,requirement:row.requirement,
      details:typeof row.details==='string'?row.details.slice(0,500):'',
      updated_at:typeof row.updated_at==='string'?row.updated_at:'',
      application_end_at:typeof row.application_end_at==='string'?row.application_end_at:null,
      store_name:typeof row.store_name==='string'?row.store_name:'',
      prefecture:typeof row.prefecture==='string'?row.prefecture:'',
      event_title:typeof row.event_title==='string'?row.event_title:''};
  }

  function lotteryOnsiteSummary(url) {
    const reports=lotteryOnsiteReports.get(url) || [];
    const yes=reports.filter(x=>x.requirement==='required').length;
    const no=reports.filter(x=>x.requirement==='not_required').length;
    return {state:yes&&no?'conflict':yes?'required':no?'not_required':'unknown',
      yes,no,reports};
  }

  function lotteryOnsiteMyReport(url) {
    const uid=authUser?.id;
    return uid ? (lotteryOnsiteReports.get(url)||[]).find(x=>x.user_id===uid)||null : null;
  }

  function lotteryOnsiteSharedHtml(url) {
    const data=lotteryOnsiteSummary(url);
    const names={required:'現地対応が必要との報告あり',not_required:'現地対応は不要との報告あり',
      conflict:'⚠ 報告が分かれています',unknown:'現地対応：情報未登録'};
    // Report text is user provided, unverified and escaped against HTML injection.
    const details=data.reports.filter(x=>x.details).slice(0,3)
      .map(x=>`<li><strong>${x.requirement==='required'?'必要':'不要'}との報告：</strong> ${escape(x.details)}</li>`).join('');
    return `<section class="lp-onsite-shared" aria-label="みんなの現地対応情報">
      <strong>📍 ${lotteryOnsiteError?'⚠ 現地対応情報の取得に失敗':names[data.state]}</strong>
      ${lotteryOnsiteError?`<p>${escape(lotteryOnsiteError)}</p>`:''}
      ${data.reports.length?`<p>利用者からの報告：必要 ${data.yes}件 ／ 不要 ${data.no}件</p>`:''}
      ${details?`<details><summary>現地対応に関する報告内容</summary><ul>${details}</ul></details>`:''}
      <p class="lp-onsite-disclaimer">利用者の報告です。正確な応募条件は公式ページで確認してください。</p>
      <button type="button" data-lp-onsite="edit" data-url="${escape(url)}">${lotteryOnsiteMyReport(url)?'自分の報告を編集':'現地対応情報を共有'}</button>
    </section>`;
  }

  async function refreshLotteryOnsiteReports(force=false) {
    if (!supabaseClient) return;
    if (!force && lotteryOnsiteLastFetch && Date.now()-lotteryOnsiteLastFetch<60000) return;
    if (lotteryOnsiteFetching) return lotteryOnsiteFetching;
    const seq=++lotteryOnsiteSequence;
    const run=(async()=>{
      try {
        const all=[];
        // Supabase projects often cap a query at 1,000 rows. Paginate so
        // growing community reports do not silently omit older events.
        for(const table of [LP_ONSITE_TABLE,LP_EXT_ONSITE_TABLE]){
          for(let offset=0;offset<10000;offset+=500){
            const {data,error}=await supabaseClient.from(table)
              .select('user_id,event_url,requirement,details,updated_at,application_end_at,store_name,prefecture,event_title')
              .order('updated_at',{ascending:false}).range(offset,offset+499);
            if(error)throw error;
            if(seq!==lotteryOnsiteSequence)return;
            all.push(...(data||[]));
            if(!data||data.length<500)break;
          }
        }
        const next=new Map();
        for(const row of all){
          const record=lotteryOnsiteClean(row);
          if (!record) continue;
          const group=next.get(record.event_url)||[];
          if (!group.some(x=>x.user_id===record.user_id)) group.push(record);
          next.set(record.event_url,group);
        }
        lotteryOnsiteReports=next;
        lotteryOnsiteLastFetch=Date.now();
        lotteryOnsiteError='';
      } catch(e) {
        if(seq!==lotteryOnsiteSequence) return;
        lotteryOnsiteError='共有の現地対応情報を取得できませんでした：'+String(e.message||e);
        console.warn(lotteryOnsiteError);
      } finally {
        if(seq===lotteryOnsiteSequence && $('lpCards')) renderLottery();
      }
    })();
    lotteryOnsiteFetching=run;
    try {await run;} finally {if(lotteryOnsiteFetching===run)lotteryOnsiteFetching=null;}
  }


  // The Postgres cron snapshots finished community reports independently
  // of any client. This browser only reads immutable archived results.
  async function refreshLotteryOnsiteArchive(force=false){
    if(!supabaseClient)return;
    if(!force && lotteryOnsiteArchiveLastFetch &&
      Date.now()-lotteryOnsiteArchiveLastFetch<60000)return;
    if(lotteryOnsiteArchiveFetching)return lotteryOnsiteArchiveFetching;
    lotteryOnsiteArchiveFetching=(async()=>{
      try{
        const rows=[];
        for(const table of [LP_ONSITE_ARCHIVE_TABLE,LP_EXT_ONSITE_ARCHIVE_TABLE]){
          for(let offset=0;offset<10000;offset+=500){
            const {data,error}=await supabaseClient.from(table)
              .select('event_url,store_name,prefecture,event_title,application_end_at,required_count,not_required_count,required_details,archived_at')
              .order('application_end_at',{ascending:false}).range(offset,offset+499);
            if(error)throw error;
            rows.push(...(data||[]));
            if(!data||data.length<500)break;
          }
        }
        lotteryOnsiteArchiveRows=rows.filter(x=>safeLotteryUrl(x.event_url))
          .sort((a,b)=>Date.parse(b.application_end_at)-Date.parse(a.application_end_at));
        lotteryOnsiteHistoryExact=lotteryBuildOnsiteHistoryIndex(lotteryOnsiteArchiveRows);
        lotteryOnsiteArchiveLastFetch=Date.now();
        lotteryOnsiteArchiveError='';
      }catch(error){
        lotteryOnsiteArchiveError='アーカイブ取得失敗：'+String(error?.message||error);
        console.warn(lotteryOnsiteArchiveError);
      }finally{
        lotteryOnsiteArchiveFetching=null;
        renderLotteryOnsiteArchive();
        // The past-report alert must appear once the async archive loads.
        if($('lotteryView')?.classList.contains('active'))renderLottery();
      }
    })();
    return lotteryOnsiteArchiveFetching;
  }

  // Archived reports are grouped by the exact store name, or by a verified
  // common chain for a multi-store lottery. An archive event stays one record,
  // because its user reports do not identify separate requirements per branch.
  // Shared chain dictionary for archive headings and historical notices.
  const LP_ONSITE_ARCHIVE_CHAINS=[
    ['イエローサブマリン',['イエローサブマリン','イエサブ']],
    ['WonderGOO',['wondergoo','ワンダーグー']],
    ['TSUTAYA',['tsutaya','蔦屋書店']],
    ['古本市場',['古本市場','ふるいち']],
    ['ゲオ',['ゲオ','geo']],
    ['カードラボ',['カードラボ']],
    ['ホビーステーション',['ホビーステーション','ホビステ']],
    ['ドラゴンスター',['ドラゴンスター']],
    ['ブックオフ',['bookoff','ブックオフ']],
    ['駿河屋',['駿河屋']],
    ['ポケモンセンター',['ポケモンセンター']],
    ['ヨドバシカメラ',['ヨドバシカメラ']],
    ['ビックカメラ',['ビックカメラ']],
    ['ヤマダデンキ',['ヤマダデンキ']],
    ['トイザらス',['トイザらス']],
    ['フルコンプ',['フルコンプ']],
    ['カードボックス',['cardbox','カードボックス']],
    ['バトロコ',['バトロコ']],
    ['お宝創庫',['お宝創庫']]
  ];

  function lotteryOnsiteHistoryKey(value){
    return String(value||'').normalize('NFKC').toLocaleLowerCase('ja-JP')
      .replace(/[\s　・･._－（）()【】「」-]+/g,'');
  }

  // Only an identified shop can establish a historical match. A chain label
  // alone must not cause a warning for all its branches.
  function lotteryOnsiteSpecificStore(name){
    const key=lotteryOnsiteHistoryKey(name);
    if(key.length<5||/^(?:未確認|対象店舗|複数店舗|全国)$/.test(key))return false;
    return !LP_ONSITE_ARCHIVE_CHAINS.some(([,aliases])=>
      aliases.some(alias=>lotteryOnsiteHistoryKey(alias)===key));
  }

  // Multi-shop archive reports are indexed for each listed shop, but
  // evidence keeps its event-wide scope: it cannot prove each shop needed it.
  function lotteryBuildOnsiteHistoryIndex(rows){
    const exact=new Map();
    for(const row of rows){
      if(!row||!safeLotteryUrl(row.event_url)||Number(row.required_count||0)<=0)continue;
      const info=lotteryArchiveStoreInfo(row.store_name);
      for(const name of new Set(info.names)){
        if(!lotteryOnsiteSpecificStore(name))continue;
        const key=lotteryOnsiteHistoryKey(name);
        if(!exact.has(key))exact.set(key,[]);
        const records=exact.get(key);
        if(records.some(x=>x.url===row.event_url))continue;
        records.push({
          url:row.event_url,
          storeName:name,
          multiStoreReport:info.names.length>1,
          search:name,
          ended:lotteryDate(row.application_end_at)
        });
      }
    }
    return exact;
  }

  function lotteryOnsiteHistoryForCard(item,stores){
    if(!stores.length)return null;
    const now=Date.now();
    const names=[...new Set(stores.flatMap(store=>
      String(store?.name||'').split(/\s*・\s*/).map(name=>name.trim()).filter(Boolean)))];
    for(const name of names){
      if(!lotteryOnsiteSpecificStore(name))continue;
      const matches=lotteryOnsiteHistoryExact.get(lotteryOnsiteHistoryKey(name))||[];
      const evidence=matches.find(row=>
        row.url!==item.url&&Number.isFinite(row.ended)&&row.ended<now);
      if(evidence)return {name,evidence,multipleCurrentStores:names.length>1};
    }
    return null;
  }

  function lotteryOnsiteHistoryAlertHtml(item,stores){
    const match=lotteryOnsiteHistoryForCard(item,stores);
    if(!match)return '';
    const {name,evidence,multipleCurrentStores}=match;
    const historical=evidence.multiStoreReport
      ? '過去にこの店舗を対象に含む複数店舗抽選で、現地対応が必要との利用者報告がありました。店舗ごとの要否は未確認です。'
      : 'この店舗で行われた過去の抽選で、現地対応が必要との利用者報告がありました。';
    return '<section class="lp-onsite-history-caution" role="note" aria-label="過去の現地対応報告">'+
      '<strong>⚠️ 過去に現地対応が必要との報告あり</strong>'+
      '<p>一致した店舗：<strong>'+escape(name)+'</strong></p>'+
      '<p>'+escape(historical)+'</p>'+
      (multipleCurrentStores?'<p>※今回の対象店舗のうち、少なくとも1店舗に過去の履歴があります。</p>':'')+
      '<p>※今回の応募条件を示すものではありません。必ず公式案内をご確認ください。</p>'+
      '<button type="button" data-lp-onsite-history="'+escape(evidence.search)+'">'+
      '📚 過去の報告を見る</button></section>';
  }

  function lotteryArchiveStoreInfo(value){
    const raw=String(value||'').trim();
    if(!raw)return {title:'店舗名未確認',key:'unknown',names:[]};
    const names=raw.split(/\s*・\s*/).map(name=>name.trim()).filter(Boolean);
    if(names.length<2)return {title:raw,key:'store:'+raw.normalize('NFKC').replace(/[\s　]+/g,'').toLocaleLowerCase('ja-JP'),names};

    // Recognize chain names without mistaking an unrelated participating
    // shop for another branch of the same chain.
    const knownChains=LP_ONSITE_ARCHIVE_CHAINS;
    const canonical=name=>String(name).normalize('NFKC')
      .replace(/[\s　]+/g,'').toLocaleLowerCase('ja-JP');
    const normalized=names.map(canonical);
    // Normalize aliases too, including mixed-case Latin store names.
    const matches=knownChains.map(([chain,prefixes])=>({
      chain,
      count:normalized.filter(name=>prefixes.some(prefix=>
        name.startsWith(canonical(prefix)))).length
    })).filter(x=>x.count>0).sort((a,b)=>b.count-a.count);
    const best=matches[0];
    const competing=matches.some(x=>x!==best&&x.count>0);
    const count=best?.count||0;
    // Multi-shop lottery: tolerate up to 2 unmatched store names when
    // >=90% belong to a single recognized chain and no known chain conflicts.
    const confident=best && (!matches[1]||matches[1].count<count) && (
      count===names.length ||
      (names.length>=5 && count>=Math.ceil(names.length*0.9) &&
        names.length-count<=2 && !competing)
    );
    let primary=confident?best.chain:'';
    if(!primary){
      // For an unlisted chain, use a genuinely shared shop-name prefix,
      // not generic terms such as "カードショップ".
      let prefix=names[0];
      for(const name of names.slice(1)){
        let i=0;
        while(i<prefix.length&&i<name.length&&prefix[i]===name[i])i++;
        prefix=prefix.slice(0,i);
        if(!prefix)break;
      }
      prefix=prefix.trim().replace(/[\s　・･._－ー\-]+$/,'');
      if(prefix.length>=4&&prefix.length<=30&&
         !/^(?:カードショップ|トレカショップ|ホビーショップ|ゲームショップ|ショップ|トレカ)$/.test(prefix)){
        primary=prefix;
        primaryCount=names.length;
      }
    }
    const heading=primary||names[0]+' ほか'+(names.length-1)+'店舗';
    // Mixed chains are distinct groups keyed by their full, sorted store set.
    // Never treat an event-wide report as proven for each individual branch.
    const key=primary
      ? 'chain:'+primary.normalize('NFKC').replace(/[\s　]+/g,'').toLocaleLowerCase('ja-JP')
      : 'mixed:'+normalized.slice().sort().join('|');
    return {title:heading,key,names};
  }

  function lotteryArchiveStoresHtml(value){
    const names=lotteryArchiveStoreInfo(value).names;
    if(names.length<2)return '';
    return '<details class="lp-onsite-archive-stores">'+
      '<summary>🏬 対象店舗一覧（'+names.length+'件）</summary>'+
      '<ul>'+names.map(name=>'<li>'+escape(name)+'</li>').join('')+'</ul>'+
      '</details>';
  }

  function lotteryArchiveEventHtml(row){
    const notes=Array.isArray(row.required_details)?row.required_details
      .filter(x=>typeof x==='string'&&x.trim()).slice(0,40):[];
    const stores=lotteryArchiveStoresHtml(row.store_name);
    return '<div class="lp-onsite-archive-event-body">'+
      stores+
      (stores?'<p class="lp-onsite-archive-scope">※複数店舗が対象の抽選です。利用者報告は店舗別に分かれていないため、各店の応募条件は公式情報でご確認ください。</p>':'')+
      '<p>地域：'+escape(row.prefecture||'未確認')+'</p>'+
      '<p>抽選：'+escape(row.event_title||'イベント名未確認')+'</p>'+
      '<p>応募終了：'+escape(lotteryJapaneseDate(row.application_end_at)||'未確認')+'</p>'+
      '<p>現地対応が必要 '+Number(row.required_count||0)+'件'+
        (Number(row.not_required_count)>0?' ／ 不要 '+Number(row.not_required_count)+'件':'')+'</p>'+
      (notes.length?'<strong>当時報告された対応内容</strong><ul>'+
        notes.map(note=>'<li>'+escape(note)+'</li>').join('')+'</ul>':
        '<p>具体的な対応内容の記載はありません。</p>')+
      '<p>※過去の利用者報告です。現在の条件は公式情報を確認してください。</p>'+
      '<a href="'+escape(row.event_url)+
        '" target="_blank" rel="noopener noreferrer">当時の抽選URL ↗</a>'+
      '</div>';
  }

  function renderLotteryOnsiteArchive(){
    const root=$('lpOnsiteArchive'),list=$('lpOnsiteArchiveList'),
      status=$('lpOnsiteArchiveStatus');
    if(!root||!list||!status)return;
    $('lpOnsiteArchiveCount').textContent=lotteryOnsiteArchiveRows.length+'件';
    const search=String($('lpOnsiteArchiveSearch')?.value||'')
      .trim().normalize('NFKC').toLocaleLowerCase('ja-JP');
    const norm=value=>String(value||'').normalize('NFKC').toLocaleLowerCase('ja-JP');
    // Build groups from archived rows only. No back-end records are changed.
    const groups=new Map();
    for(const row of lotteryOnsiteArchiveRows){
      const info=lotteryArchiveStoreInfo(row.store_name);
      const key=info.key==='unknown'?'unknown:'+row.event_url:info.key;
      if(!groups.has(key))groups.set(key,{key,title:info.title,rows:[]});
      groups.get(key).rows.push(row);
    }
    const visible=[];
    for(const group of groups.values()){
      const groupNameMatches=search&&norm(group.title).includes(search);
      const rows=!search||groupNameMatches?group.rows:group.rows.filter(row=>
        [row.store_name,row.prefecture,row.event_title,row.event_url,
          ...(Array.isArray(row.required_details)?row.required_details:[])]
        .filter(value=>typeof value==='string').some(value=>norm(value).includes(search)));
      if(rows.length)visible.push({...group,rows});
    }
    const matchingRows=visible.reduce((total,group)=>total+group.rows.length,0);
    const shownGroups=visible.slice(0,lotteryOnsiteArchiveLimit);
    status.textContent=lotteryOnsiteArchiveError||
      ('保存済み '+lotteryOnsiteArchiveRows.length+'件 ／ 店舗別 '+
        groups.size+'グループ ／ 表示 '+shownGroups.length+'グループ'+
        (search?'（検索結果 '+visible.length+'グループ・'+matchingRows+'件）':''));
    // Keep manually opened groups/events expanded when data re-renders.
    const openGroups=new Set(Array.from(list.querySelectorAll(
      'details.lp-onsite-archive-group[open]'),node=>node.getAttribute('data-group-key')));
    const openEvents=new Set(Array.from(list.querySelectorAll(
      'details.lp-onsite-archive-event[open]'),node=>node.getAttribute('data-event-key')));
    list.innerHTML=shownGroups.length?shownGroups.map(group=>{
      const groupOpen=openGroups.has(group.key);
      const entries=group.rows.length===1
        ? '<article class="lp-onsite-archive-card">'+
          '<h4>'+escape(group.rows[0].event_title||'イベント名未確認')+'</h4>'+
          lotteryArchiveEventHtml(group.rows[0])+'</article>'
        : group.rows.map(row=>{
            const eventKey=group.key+'|'+row.event_url;
            const expanded=Boolean(search)||openEvents.has(eventKey);
            return '<details class="lp-onsite-archive-event" data-event-key="'+
              escape(eventKey)+'"'+(expanded?' open':'')+'>'+
              '<summary><span class="lp-onsite-archive-event-title">'+
                escape(row.event_title||'イベント名未確認')+'</span>'+
                '<span class="lp-onsite-archive-event-meta">'+
                  escape(lotteryJapaneseDate(row.application_end_at)||'終了日未確認')+
                  ' ／ 必要 '+Number(row.required_count||0)+'件</span></summary>'+
              lotteryArchiveEventHtml(row)+'</details>';
          }).join('');
      return '<details class="lp-onsite-archive-group" data-group-key="'+
        escape(group.key)+'"'+(groupOpen?' open':'')+'>'+
        '<summary><strong>🏬 '+escape(group.title)+'</strong>'+
          '<span>'+group.rows.length+'件の履歴</span></summary>'+
        '<div class="lp-onsite-archive-group-body">'+entries+'</div>'+
        '</details>';
    }).join(''):
      '<p class="hint">'+(search?'検索に一致する記録はありません。':
        'まだアーカイブはありません。締切日時が確認できた現地対応必須の報告が、応募終了後に自動保存されます。')+'</p>';
    const more=$('lpOnsiteArchiveMore');
    more.hidden=visible.length<=lotteryOnsiteArchiveLimit;
    more.textContent='さらに店舗を表示（残り'+
      Math.max(0,visible.length-lotteryOnsiteArchiveLimit)+'グループ）';
  }

  function lotteryOnsiteHandleClick(event) {
    const button=event.target.closest('button[data-lp-onsite]');
    if(!button || !event.currentTarget.contains(button))return;
    const url=button.dataset.url;
    if(!safeLotteryUrl(url))return;
    if(!authUser || !supabaseClient){
      alert('現地対応の情報を共有するにはDiscordログインが必要です。閲覧はログイン不要です。');
      switchTab('group');return;
    }
    lotteryOnsiteOpenEditor(url);
  }

  function lotteryOnsiteOpenEditor(url) {
    if (!authUser || !safeLotteryUrl(url)) return;
    const existing=lotteryOnsiteMyReport(url);
    let dlg=$('lpOnsiteEditor');
    if(!dlg){
      dlg=document.createElement('dialog');
      dlg.id='lpOnsiteEditor';
      document.body.append(dlg);
      dlg.addEventListener('click',e=>{if(e.target===dlg)dlg.close();});
    }
    dlg.innerHTML=`<h3 tabindex="-1" autofocus data-dialog-title-focus>📍 みんなに現地対応情報を共有</h3>
      <p class="lp-tracker-intro">${escape(lotteryTrackItemName(url))}</p>
      <p class="lp-tracker-intro">ここで報告した「現地対応の要否・内容」は全ユーザーに表示されます。応募・当選・自分の完了状況は共有されません。</p>
      <form id="lpOnsiteForm">
        <label>現地対応の要否
          <select name="requirement" required>
            <option value="" disabled ${existing?'':'selected'}>選択してください</option>
            <option value="required" ${existing?.requirement==='required'?'selected':''}>現地で追加対応が必要</option>
            <option value="not_required" ${existing?.requirement==='not_required'?'selected':''}>現地対応は不要</option>
          </select></label>
        <label>対応内容・条件（500文字まで）<textarea name="details" maxlength="500" rows="4" placeholder="例：抽選前に店頭で会員登録が必要。対象店舗・期限なども記入してください。">${escape(existing?.details||'')}</textarea></label>
        <p class="lp-tracker-intro">※利用者による情報提供です。ほかの利用者と内容が異なる場合は両方の報告を表示します。公式ページで条件をご確認ください。</p>
        <div class="lp-track-modal-actions"><button type="submit" class="primary">全ユーザーに共有する</button><button type="button" id="lpOnsiteClose">閉じる</button>
          ${existing?'<button type="button" id="lpOnsiteDelete">自分の報告を削除</button>':''}</div>
        <p id="lpOnsiteMessage" role="status" aria-live="polite"></p>
      </form>`;
    $('lpOnsiteClose').addEventListener('click',()=>dlg.close());
    $('lpOnsiteDelete')?.addEventListener('click',async()=>{
      if(confirm('自分が共有した現地対応情報を削除しますか？'))await lotteryOnsiteDelete(url);
    });
    $('lpOnsiteForm').addEventListener('submit',async e=>{
      e.preventDefault();
      const fd=new FormData(e.currentTarget);
      await lotteryOnsiteSave(url,{requirement:String(fd.get('requirement')),
        details:String(fd.get('details')||'').trim().slice(0,500)});
    });
    showLotteryEditorDialog(dlg);
  }

  async function lotteryOnsiteSave(url,values) {
    if(lotteryOnsiteSaving || !authUser || !supabaseClient || !safeLotteryUrl(url))return;
    if(!['required','not_required'].includes(values.requirement))return;
    const uid=authUser.id;
    // Save event identity while the live event is still in the public feed.
    const item=lotteryItems.find(x=>x.url===url)||lotteryBaseItems.find(x=>x.url===url);
    const previous=lotteryOnsiteMyReport(url);
    const names=item?[...new Set(lotteryStoreEntries(item).map(x=>x.name).filter(Boolean))]:[];
    const areas=item?lotteryPrefectures(item):[];
    const end=item?lotteryDate(item.application_end_at,true):NaN;
    const payload={user_id:uid,event_url:url,requirement:values.requirement,
      details:String(values.details||'').slice(0,500),
      application_end_at:Number.isFinite(end)?new Date(end).toISOString():(previous?.application_end_at||null),
      store_name:String(names.join('・')||item?.store_name||previous?.store_name||'').slice(0,1000),
      prefecture:String(areas.join('・')||previous?.prefecture||'').slice(0,600),
      event_title:String(item?.official_event_title||item?.product_name||
        (item?.event_title_provisional?'':item?.event_title)||previous?.event_title||'').slice(0,500)};
    lotteryOnsiteSaving=true;
    const status=$('lpOnsiteMessage');
    if(status)status.textContent='共有内容を保存中…';
    try{
      const {data,error}=await supabaseClient.from(lotteryOnsiteTableFor(url))
        .upsert(payload,{onConflict:'user_id,event_url'})
        .select('user_id,event_url,requirement,details,updated_at,application_end_at,store_name,prefecture,event_title').single();
      if(error)throw error;
      if(authUser?.id!==uid)return;
      const record=lotteryOnsiteClean(data);
      if(record){
        const group=(lotteryOnsiteReports.get(url)||[]).filter(x=>x.user_id!==uid);
        lotteryOnsiteReports.set(url,[record,...group]);
      }
      lotteryOnsiteLastFetch=0;
      $('lpOnsiteEditor')?.close();
      renderLottery();renderLotteryTrackerSummary();
      refreshLotteryOnsiteReports(true);
    } catch(e) {
      if(authUser?.id===uid && status)status.textContent='保存失敗：'+String(e.message||e);
    } finally {lotteryOnsiteSaving=false;}
  }

  async function lotteryOnsiteDelete(url) {
    if(lotteryOnsiteSaving || !authUser || !supabaseClient || !safeLotteryUrl(url))return;
    const uid=authUser.id;
    lotteryOnsiteSaving=true;
    try{
      const {error}=await supabaseClient.from(lotteryOnsiteTableFor(url))
        .delete().eq('user_id',uid).eq('event_url',url);
      if(error)throw error;
      if(authUser?.id!==uid)return;
      lotteryOnsiteReports.set(url,(lotteryOnsiteReports.get(url)||[]).filter(x=>x.user_id!==uid));
      lotteryOnsiteLastFetch=0;
      $('lpOnsiteEditor')?.close();
      renderLottery();renderLotteryTrackerSummary();
      refreshLotteryOnsiteReports(true);
    } catch(e) {
      const status=$('lpOnsiteMessage');if(status)status.textContent='削除失敗：'+String(e.message||e);
    } finally {lotteryOnsiteSaving=false;}
  }

  // ========================================
  // 開発者専用：LivePocketの登録済みイベントを手動再確認
  // サーバーでもSupabase JWTを検証する。ブラウザにGitHub PATは置かない。
  // ========================================
  const LP_DEV_RECHECK_API = 'https://livepocket-backup-trigger.takahiro9455.workers.dev/admin/recheck';
  let lpDevRecheckBusy = false;
  // v21.97: exact unresolved queue generated by the backend's own selector.
  const LP_DEV_REVIEW_URL='./livepocket_unresolved_review.json';
  const LP_DEV_MISSING_LABELS={title:'イベント名',store:'店舗名',deadline:'応募締切'};
  let lpDevReviewRows=[],lpDevReviewLoaded=false,lpDevReviewLoading=false;
  let lpDevReviewSaving=false,lpCardReviewUrl='',lpDevReviewOpening=false;
  const LP_DEV_RESULTS_URL = './livepocket_check_summary.json';
  let lpDevReportLoading = false;
  // A tap made while an automatic poll is active is queued, never discarded.
  let lpDevManualRefreshQueued = false;
  let lpDevResultSignature = '';
  let lpDevReportTimer = null;
  let lpDevReportSince = 0;
  let lpDevLastSeenManualRun = '';
  let lpDevWaitingPreviousRun = '';
  const LP_DEV_REPORT_POLL_MS = 15000;
  const LP_DEV_REPORT_TIMEOUT_MS = 5 * 60 * 1000;

  function lpDevReportDate(value) {
    const date = new Date(value || '');
    return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat('ja-JP', {
      timeZone: 'Asia/Tokyo', year:'numeric',month:'2-digit',day:'2-digit',
      hour:'2-digit',minute:'2-digit',hour12:false
    }).format(date) : '不明';
  }

  // v21.75: Organize developer tools into native, accessible accordions.
  // Move each existing panel WITHOUT cloning so element IDs, listeners,
  // Supabase saves and refresh buttons keep working.
  function devWrapPanel(panel) {
    if (!panel || panel.parentElement?.matches('details.dev-accordion')) return;
    const heading=panel.querySelector(':scope > h3, :scope > h4, :scope > strong');
    const title=heading?.textContent?.trim() || '管理項目';
    heading?.classList.add('dev-accordion-original-heading');
    const fold=document.createElement('details');
    fold.className='dev-accordion';
    const summary=document.createElement('summary');
    summary.className='dev-accordion-summary';
    summary.textContent=title;
    fold.appendChild(summary);
    panel.before(fold);
    fold.appendChild(panel);
    panel.classList.add('dev-accordion-body');
    // Intentionally omit the open attribute: default is compact/closed.
  }

  // v21.124: Effective public catalog and manual corrections (no private accounts).
  function lpDevUnifiedSnapshot(){
    return {base:lotteryBaseItems,items:lotteryItems,
      card:lpCardOverrides,location:lpLocationOverrides,
      cloud:lpCloudOverrides,external:lpExtOverrides,diagnostics:lpDevReviewRows};
  }
  async function lpDevUnifiedOpenEditor(url, editCard=isLivePocketEventUrl(url)){
    if(!isDeveloper()||!safeLotteryUrl(url))throw Error('開発者ログインが必要です。');
    if(!lotteryBaseItems.some(item=>item.url===url))await loadLotteryEvents(true);
    if(!lotteryBaseItems.some(item=>item.url===url))throw Error('登録済みの抽選が見つかりません。');
    if(editCard){
      if(!lpCardReady&&!await lpCardRefresh(true))throw Error('カード修正情報を取得できません。');
      lpCardOpen(url);
      if(!$('lpCardDialog')?.open)throw Error('編集画面を開けませんでした。');
    }else{
      if(!lpExtReady&&!await lpExtRefresh(true))throw Error('外部抽選の修正情報を取得できません。');
      await lpExtOpen(url);
      if(!$('lpExtDialog')?.open)throw Error('外部抽選の編集画面を開けませんでした。');
    }
  }

  async function lpDevFetchOne(url){
    if(!isDeveloper()||!supabaseClient||!lotteryBaseItems.some(item=>item.url===url))
      throw Error('開発者ログインと登録済み抽選が必要です。');
    if(isLivePocketEventUrl(url)){
      const canonical=url.replace(/\/$/,'');
      const {data,error}=await supabaseClient.rpc('livepocket_individual_request_v1',{p_url:canonical});
      if(error)throw Error(error.message||'ライポケの取得を受け付けられませんでした。');
      if(!data||!data.request_id)throw Error('ライポケの取得受付を確認できませんでした。');
      let dispatch='already';
      if(data.status==='pending'){
        // The authenticated existing dispatcher holds the GitHub credential.
        // A one-use DB marker makes this run target only this event.
        dispatch='fallback';
        try{
          const session=await supabaseClient.auth.getSession();
          const token=session?.data?.session?.access_token;
          if(session.error||!token||session.data.session.user?.id!==DEVELOPER_USER_ID)
            throw Error('session unavailable');
          const marked=await supabaseClient.rpc('livepocket_individual_mark_dispatch_v1',{p_id:data.request_id});
          if(marked.error)throw marked.error;
          if(!marked.data)dispatch='already';
          else{
            const controller=new AbortController();
            const timer=setTimeout(()=>controller.abort(),10000);
            try{
              const response=await fetch(LP_DEV_RECHECK_API,{method:'POST',mode:'cors',cache:'no-store',
                headers:{'Content-Type':'application/json','Authorization':'Bearer '+token},
                body:JSON.stringify({batch:12}),signal:controller.signal});
              if(!response.ok)throw Error('dispatch unavailable');
              dispatch='started';
            }finally{clearTimeout(timer);}
          }
        }catch(error){console.warn('ライポケ即時起動を依頼できませんでした:',error?.message||error);}
      }
      return {...data,livepocket:true,dispatch};
    }
    const {data,error}=await supabaseClient.functions.invoke('lottery-individual-fetch',{body:{url}});
    if(error){
      let detail='';
      try{detail=(await error.context?.json())?.error||'';}catch(_){}
      throw Error(detail||'個別取得に失敗しました。');
    }
    if(data?.error)throw Error(data.error);
    return data;
  }
  async function lpDevLivepocketFetches(){
    if(!isDeveloper()||!supabaseClient)return [];
    const {data,error}=await supabaseClient.rpc('livepocket_individual_list_v1');
    if(error)throw Error(error.message||'ライポケの取得状態を確認できませんでした。');
    return Array.isArray(data)?data:[];
  }
  async function lpDevOpenFetchedEditor(url,fields){
    const livePocket=isLivePocketEventUrl(url);
    const base=lotteryBaseItems.find(item=>item.url===url);
    if(fields?.product_name||fields?.event_title){
      fields=resolveLotteryProductMaster({...fields,
        review_category:fields.review_category||base?.review_category,
        official_event_title:fields.official_event_title||fields.event_title});
    }
    const editCard=livePocket||!!fields?.product_name||LOTTERY_SHARED_SCHEDULE_FIELDS.some(name=>fields?.[name]);
    await lpDevUnifiedOpenEditor(url,editCard);
    const cardFields=lpCardOverrides.get(url)?.edited_fields||[];
    const form=$(editCard?'lpCardForm':'lpExtForm');
    for(const name of ['review_category','product_type']){
      const input=form.elements.namedItem(name),value=fields?.[name];
      if(input&&(!input.value||input.value==='unknown')&&[...input.options].some(option=>option.value===value))
        input.value=value;
    }
    if(editCard){
      const unverifiedTitle=!livePocket&&base?.external_url_unverified&&
        !lpExtOverrides.get(url)?.event_title&&!cardFields.includes('event_title');
      for(const name of ['event_title','product_name','application_start_at','application_end_at',...LOTTERY_SHARED_SCHEDULE_FIELDS]){
        const input=form.elements.namedItem(name),value=fields?.[name];
        if(name==='product_name'&&cardFields.includes(name))continue;
        const replaceProduct=name==='product_name'&&fields?.catalog_product_id&&
          !lotteryMasterMatches(input?.value,form.elements.namedItem('review_category')?.value).matches.size;
        if(input&&(!input.value||(name==='event_title'&&unverifiedTitle)||replaceProduct)&&typeof value==='string'&&value)
          input.value=name.startsWith('application_')?lpExtDateInput(value):
            LOTTERY_SHARED_SCHEDULE_FIELDS.includes(name)?lotterySharedScheduleValue(fields,name):value.slice(0,200);
      }
      normalizeCatalogProductInput(form);
      const stores=Array.isArray(fields?.stores)?fields.stores:[{name:fields?.store_name,prefecture:fields?.prefecture}];
      const found=stores.filter(row=>
        row&&typeof row.name==='string'&&row.name.trim()&&row.name.length<=200)
        .slice(0,LP_CARD_MAX_STORES).map(row=>({name:row.name.trim(),
          prefecture:LP_MANUAL_AREAS.includes(row.prefecture)?row.prefecture:''}));
      const current=lpCardStoreRead(false).filter(row=>row.name);
      if(!current.length&&found.length){
        lpCardStoreRender(found);
        $('lpCardStoresFold').open=found.length>1;
      }else if(current.length&&found.length){
        // Only fill an absent prefecture when the exact same store has one
        // unambiguous matching candidate. Never replace existing stores.
        let changed=false;
        for(const row of current){
          const key=lpPresetStoreKey({name:row.name,prefecture:''});
          const matches=found.filter(item=>lpPresetStoreKey({name:item.name,prefecture:''})===key&&item.prefecture);
          const areas=[...new Set(matches.map(item=>item.prefecture))];
          if(!row.prefecture&&areas.length===1){row.prefecture=areas[0];changed=true;}
        }
        if(changed)lpCardStoreRender(current);
      }
      lpCardSetStatus('取得した候補を入力しました。内容を確認して保存してください。');
      return;
    }
    for(const name of ['event_title','application_start_at','application_end_at']){
      const input=form.elements.namedItem(name),value=fields?.[name];
      if(input&&!input.value&&typeof value==='string')input.value=name==='event_title'?value.slice(0,200):lpExtDateInput(value);
    }
    const rows=[...form.querySelectorAll('[data-lp-ext-store-row]')];
    if(rows.length===1){
      const name=rows[0].querySelector('[data-lp-ext-store-name]');
      const pref=rows[0].querySelector('[data-lp-ext-store-pref]');
      if(name&&!name.value&&typeof fields?.store_name==='string')name.value=fields.store_name.slice(0,200);
      if(pref&&!pref.value&&LP_MANUAL_AREAS.includes(fields?.prefecture))pref.value=fields.prefecture;
    }
    $('lpExtEditorStatus').textContent='取得した候補を空欄に入力しました。内容を確認して保存してください。';
  }

  function initDevAccordions(){
    const view=$('devView');
    if(!view)return;
    for(const panel of [...view.querySelectorAll(':scope > .store-tools')]){
      devWrapPanel(panel);
    }
    // The page-unavailable controls live inside the title-correction panel;
    // keep their own second-level fold rather than expanding all at once.
    devWrapPanel($('lpMissingPanel'));
    // Keep older editor controls reachable in a single advanced fold.
    // Move original nodes, not clones: input state and handlers are preserved.
    if(!$('lpDevAdvancedTools')){
      const advanced=document.createElement('details');
      advanced.id='lpDevAdvancedTools';advanced.className='lp-dev-advanced-tools';
      const summary=document.createElement('summary');
      summary.textContent='🧰 従来の個別修正・再確認ツール';
      advanced.appendChild(summary);
      for(const id of ['lpExtManage','lpManualPanel','lpLocationPanel','lpDevRecheckPanel']){
        const panel=$(id),fold=panel?.closest('details.dev-accordion');
        if(fold)advanced.appendChild(fold);
      }
      view.appendChild(advanced);
    }
    $('devFoldAll')?.addEventListener('click',()=>{
      for(const fold of view.querySelectorAll('details.dev-accordion')) fold.open=false;
      if($('lpDevAdvancedTools'))$('lpDevAdvancedTools').open=false;
    });
  }

  function lpDevNumeric(stats, key) {
    const value = stats?.[key];
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }

  // v21.18: server-aggregated Japanese-calendar daily new event counts.
  // Counts originate from first-seen URL checkpoints, not update timestamps
  // or user-local storage. Render ONLY within the developer-only view.
  function lpDevDailyPanel() {
    if (!isDeveloper()) return null;
    let host = $('lpDevDailyPanel');
    if (!host) {
      const panel = $('lpDevRecheckPanel');
      const before = panel?.closest('details.dev-accordion') || panel;
      if (!before) return null;
      host = document.createElement('div');
      host.id = 'lpDevDailyPanel';
      host.className = 'store-tools lp-dev-recheck';
      host.innerHTML = '<h3>📈 今日の抽選追加数</h3><div id="lpDevDailyContent" role="status" aria-live="polite"></div>';
      before.before(host);
      devWrapPanel(host);
    }
    return $('lpDevDailyContent');
  }

  // v21.65: current outstanding queue, independent of the previous run's 12.
  function lpDevReviewRender(){
    const list=$('lpDevReviewList'),status=$('lpDevReviewStatus');
    if(!isDeveloper()||!list||!lpDevReviewLoaded)return;
    const search=String($('lpDevReviewSearch')?.value||'').trim().toLocaleLowerCase('ja-JP');
    const rows=lpDevReviewRows.map(row=>{
      const item=lotteryItems.find(x=>x.url===row.url);
      const liveMissing=item&&window.TorecaUnifiedReview?.fieldsFor?.(
        {url:row.url},item,row,lpDevUnifiedSnapshot());
      return {...row,missing:Array.isArray(liveMissing)?
        row.missing.filter(kind=>liveMissing.includes(kind)):row.missing};
    }).filter(row=>row.missing.length&&!lpCardOverrides.get(row.url)?.review_complete&&
      !lpCardOverrides.get(row.url)?.is_hidden);
    const filtered=rows.filter(row=>!search||
      [row.url,row.event_title,row.store_name].join(' ').toLocaleLowerCase('ja-JP').includes(search));
    const resolved=lpDevReviewRows.length-rows.length;
    $('lpDevReviewCount').textContent=rows.length+'件';
    status.textContent='未解決 '+rows.length+'件 ／ 修正済み・公式確認済み '+resolved+
      '件。カード修正も項目ごとに自動反映しています。';
    list.innerHTML=filtered.length?filtered.map(row=>{
      const missing=row.missing.map(x=>LP_DEV_MISSING_LABELS[x]).filter(Boolean);
      const http=Number(row.last_http_status);
      const failures={browser_timeout:'ページ取得がタイムアウト',browser_no_response:'ページから応答なし',
        browser_http_error:'ページ取得に失敗',browser_blocked:'サイト側のアクセス制限',
        browser_blocked_or_empty:'認証画面・アクセス制限',browser_error:'ページ取得エラー',
        browser_unverified_page:'イベント本文を確認できませんでした'};
      const failure=failures[row.last_check_status]||'';
      const detail=failure+(failure&&http>=400&&http<=599?'（HTTP '+http+'）':'');
      const retryAt=row.queue==='retry_wait'&&Number.isFinite(Date.parse(row.next_retry_at||''))?
        '再確認可能：'+lpDevReportDate(row.next_retry_at):'';
      return '<div class="lp-dev-review-row">'+
        '<strong>'+escape(row.event_title||'イベント名未確認')+'</strong>'+
        '<span class="lp-dev-review-state">'+(row.queue==='retry_wait'?'⏳ 再試行待ち':'🔎 今すぐ確認')+'</span>'+
        (detail?'<p class="hint">'+escape(detail)+'</p>':'')+
        (retryAt?'<p class="hint">'+escape(retryAt)+'</p>':'')+
        '<div class="lp-dev-review-missing">'+missing.map(x=>'<span>'+escape(x)+'未確認</span>').join('')+'</div>'+
        '<p class="hint">店舗：'+escape(row.store_name||'未確認')+
        ' ／ 地域：'+escape(row.prefecture||'未確認')+'</p>'+
        '<a href="'+escape(row.url)+'" target="_blank" rel="noopener noreferrer">公式ページを確認 ↗</a>'+
        '<button type="button" data-lp-dev-review-open="'+escape(row.url)+'">✏️ 修正して確認完了</button>'+
        '</div>';
    }).join(''):'<p class="hint">✅ 該当する未解決URLはありません。</p>';
  }

  async function lpDevReviewLoad(){
    if(!isDeveloper()||lpDevReviewLoading)return;
    lpDevReviewLoading=true;
    const status=$('lpDevReviewStatus'),button=$('lpDevReviewReload');
    if(button){button.disabled=true;button.textContent='取得中…';}
    status.textContent='🔄 未解決URL一覧と手動修正を取得しています…';
    try{
      const res=await fetch(LP_DEV_REVIEW_URL+'?v='+Date.now(),{cache:'no-store'});
      if(!res.ok)throw Error(res.status===404?
        '一覧の生成待ちです。GitHub Actionsの次回集計後に「一覧を更新」を押してください。':
        'HTTP '+res.status);
      const body=await res.json();
      if(body?.schema_version!==1||body?.source!=='v21_97_manual_review_queue'||
         !Array.isArray(body.items)||body.items.length!==body.total||
         body.items.some(x=>!isLivePocketEventUrl(x.url)||
           !Array.isArray(x.missing)||!x.missing.every(k=>Object.hasOwn(LP_DEV_MISSING_LABELS,k))||
           !['ready','retry_wait'].includes(x.queue)))
         throw Error('未解決一覧のデータ形式が正しくありません。');
      if(!await lpCardRefresh(true))throw Error('手動修正データを取得できません：'+lpCardError);
      lpDevReviewRows=body.items;
      lpDevReviewLoaded=true;
      lpDevReviewRender();
      window.TorecaUnifiedReview?.render?.();
    }catch(error){status.textContent='⚠ '+String(error?.message||error);}
    finally{
      lpDevReviewLoading=false;
      if(button){button.disabled=false;button.textContent='一覧を更新';}
    }
  }

  // Review queue entries are loaded independently of the lottery tab.
  // Ensure the source list and card overrides exist before opening the editor.
  // Previously the click silently did nothing because lpCardOpen returned
  // when lotteryBaseItems was empty (typical when opening Developer first).
  async function lpDevReviewOpen(url){
    if(!isDeveloper()||!lpDevReviewLoaded||
       !lpDevReviewRows.some(x=>x.url===url)||lpDevReviewOpening)return;
    lpDevReviewOpening=true;
    const status=$('lpDevReviewStatus');
    const buttons=[...$('lpDevReviewList').querySelectorAll('button[data-lp-dev-review-open]')];
    buttons.forEach(button=>button.disabled=true);
    try {
      if(!lotteryBaseItems.some(x=>x.url===url)){
        status.textContent='🔄 編集に必要な抽選データを読み込んでいます…';
        await loadLotteryEvents(true);
      } else if(lotteryLoading){
        await lotteryLoading;
      }
      if(!lotteryBaseItems.some(x=>x.url===url))
        throw Error('対象の抽選が公開一覧にありません。抽選タブで「更新」を押し、一覧の同期を確認してください。');
      if(!lpCardReady && !await lpCardRefresh(true))
        throw Error('カード修正データを取得できません：'+lpCardError);
      lpCardOpen(url);
      if(!$('lpCardDialog')?.open)
        throw Error('編集画面を開けませんでした。Discordログインとカードデータの読み込みを確認してください。');
      lpCardReviewUrl=url;
      const row=lpDevReviewRows.find(x=>x.url===url);
      const missing=(row.missing||[]).map(k=>LP_DEV_MISSING_LABELS[k]).filter(Boolean);
      $('lpCardReviewMissing').textContent='今回確認が必要：'+missing.join('・')+
        '。修正内容と確認方法を入力し、「変更を保存」を押すと完了に移ります。';
      $('lpCardReviewConfirm').hidden=false;
      if(row.missing.includes('store'))$('lpCardStoresFold').open=true;
      $('lpCardReset').hidden=true;
      status.textContent='✏️ 編集画面を開きました。公式情報を確認して保存してください。';
    }catch(error){
      status.textContent='⚠ '+String(error?.message||error);
    }finally{
      lpDevReviewOpening=false;
      buttons.forEach(button=>button.disabled=false);
    }
  }

  function renderLpDevReviewProgress(progress){
    const host=$('lpDevReviewProgress');
    if(!host||!isDeveloper())return;
    const names=[
      ['ready','今すぐ再確認できるURL'],
      ['retry_wait','再試行の待機中'],
      ['completed','必要情報の確認完了'],
      ['expired','応募期間終了'],
      ['removed','ページなし確定'],
      ['new_pending','新着・自動処理待ち'],
      ['quarantined','異常データ等で保留']
    ];
    const valid=progress?.status==='ok' &&
      progress.source==='v21_65_manual_selector' &&
      Number.isSafeInteger(progress.total) && progress.total>=0 &&
      names.every(([key])=>Number.isSafeInteger(progress[key])&&progress[key]>=0) &&
      Number.isSafeInteger(progress.next_batch_size) &&
      progress.next_batch_size>=0 && progress.next_batch_size<=12 &&
      typeof progress.access_cooldown==='boolean' &&
      names.reduce((total,[key])=>total+progress[key],0)===progress.total;
    if(!valid){
      host.innerHTML='<p class="hint">⚠ 現在の未解決件数を取得できません。GitHub Actionsでの次回集計をお待ちください。前回実行の12件とは別の表示です。</p>';
      return;
    }
    const extraKeys=['unresolved','missing_title','missing_store','missing_deadline'];
    const extended=extraKeys.every(key=>Number.isSafeInteger(progress[key])&&progress[key]>=0);
    const unresolved=extended?progress.unresolved:progress.ready+progress.retry_wait;
    const nextAt=Number.isFinite(Date.parse(progress.next_retry_at||''))?
      lpDevReportDate(progress.next_retry_at):'未定';
    const checkedAt=Number.isFinite(Date.parse(progress.as_of||''))?
      lpDevReportDate(progress.as_of):'不明';
    if($('lpDevReviewCount')&&!lpDevReviewLoaded)
      $('lpDevReviewCount').textContent=unresolved+'件';
    host.innerHTML='<p class="hint">GitHub Actions集計：'+escape(checkedAt)+
      ' ／ 登録済みURL '+progress.total+'件</p>'+
      '<p class="hint"><strong>🔎 未解決 '+unresolved+'件</strong>（今すぐ確認 '+progress.ready+
        '件 ／ 時間待ち '+progress.retry_wait+'件）。'+
        (progress.ready===0&&progress.retry_wait>0?
          '対象が0件でも、未取得がなくなったわけではありません。':'')+'</p>'+
      (extended?
        '<p class="hint">未取得項目（重複あり）：イベント名 '+progress.missing_title+
        '件 ／ 店舗 '+progress.missing_store+'件 ／ 応募締切 '+progress.missing_deadline+
        '件。次の再試行予定：'+escape(nextAt)+'</p>':
        '<p class="hint">未取得項目と再試行予定は次のGitHub集計後に表示されます。</p>')+
      '<div class="lp-dev-results-grid">'+names.map(([key,label])=>
        '<div class="lp-dev-result-cell"><span>'+escape(label)+'</span><strong>'+
        progress[key].toLocaleString('ja-JP')+'</strong></div>').join('')+
      '<div class="lp-dev-result-cell"><span>次回の手動実行で選ぶ最大件数</span><strong>'+
        progress.next_batch_size.toLocaleString('ja-JP')+'</strong></div></div>'+
      (progress.access_cooldown?
        '<p class="hint">⚠ 現在はアクセス制限の待機中です。解除まで手動再確認を起動してもページ取得されません。</p>':'')+
      '<p class="hint">※「前回の手動再確認結果」の0件は未取得0件ではありません。手動確認はボタンを押したときだけ起動します。確認済みには商品名が不要な抽選も含みます。</p>';
  }

  function renderLpDevDailyGrowth(daily) {
    const host = lpDevDailyPanel();
    if (!host) return;
    const valid = Number.isSafeInteger(daily?.today) && daily.today >= 0 &&
      Number.isSafeInteger(daily?.yesterday) && daily.yesterday >= 0 &&
      Number.isSafeInteger(daily?.last_7_days) && daily.last_7_days >= 0 &&
      Number.isSafeInteger(daily?.registered_total) && daily.registered_total >= 0 &&
      daily.source === 'v14_first_detected_urls' &&
      /^\d{4}-\d{2}-\d{2}$/.test(daily.date_jst || '');
    if (!valid) {
      host.innerHTML = '<p class="hint">新規追加数は集計準備中です。次のGitHub Actions成功後に「結果を更新」を押してください。</p>';
      return;
    }
    const localDay = new Intl.DateTimeFormat('sv-SE', {
      timeZone:'Asia/Tokyo', year:'numeric', month:'2-digit', day:'2-digit'
    }).format(new Date());
    if (daily.date_jst !== localDay) {
      // Do not display yesterday's value under the heading "today".
      host.innerHTML = `<p class="hint">本日分は次の自動収集後に表示されます。直近の集計日：${escape(daily.date_jst)}（日本時間）</p>`;
      return;
    }
    const fields = [
      ['今日の新規追加', daily.today],
      ['昨日の新規追加', daily.yesterday],
      ['直近7日間の新規追加', daily.last_7_days],
      ['登録イベント総数', daily.registered_total]
    ];
    const since = /^\d{4}-\d{2}-\d{2}$/.test(daily.tracked_since_jst || '') ?
      daily.tracked_since_jst : '';
    host.innerHTML = `
      <p class="hint">${escape(daily.date_jst)}（日本時間）／最終集計 ${escape(lpDevReportDate(daily.as_of))}</p>
      <div class="lp-dev-results-grid">${fields.map(([label,count]) =>
        `<div class="lp-dev-result-cell"><span>${escape(label)}</span><strong>${count.toLocaleString('ja-JP')}</strong></div>`).join('')}</div>
      <p class="hint">※抽選イベントURLの初登録数です。受付終了を含み、手動再確認・名称変更・同一URLの再投稿は増加に含めません。</p>
      <p class="hint">※記録開始${since ? `：${escape(since)}（日本時間）` : '以前の日別内訳なし'}。それ以前の登録分を推測して加算しません。更新はGitHub Actions成功後「結果を更新」で反映されます。</p>`;
  }

  // v21.41: Only safe aggregate counts are rendered. No event URLs or
  // browser page content are included in the published developer summary.
  function lpDevFailureReasonsMarkup(stats) {
    const keys = [
      ['manual_fail_timeout','時間切れ','ページの読み込み時間が上限を超えた'],
      ['manual_fail_no_response','HTTP応答なし','ブラウザーがHTTP応答を取得できなかった'],
      ['manual_fail_http_error','HTTPエラー','対象ページがエラーを返した（詳細コードはCSVで確認）'],
      ['manual_fail_redirected','別ページへ移動','元のLivePocketイベントURLとは異なるページになった'],
      ['manual_fail_page_unconfirmed','イベント本文を確認できず','通信できてもイベント固有の本文を検証できなかった'],
      ['manual_fail_access_blocked','アクセス制限・確認画面','アクセス制限や確認画面などで読み取れなかった'],
      ['manual_fail_browser_error','ブラウザー処理のエラー','ブラウザーの処理中に例外が発生した'],
      ['manual_fail_other','その他・分類対象外','上記には含まれない取得不成功']
    ];
    // Old summaries were generated before these fields existed.
    if (!Object.hasOwn(stats, 'manual_fail_other')) {
      return '<section class="lp-dev-failure-report"><h4>🔎 取得できなかった理由</h4>'+
        '<p class="hint">詳しい内訳は、次回の手動再確認が完了した後に表示されます。</p></section>';
    }
    const checked = lpDevNumeric(stats,'manual_attempted');
    const successful = lpDevNumeric(stats,'manual_success');
    const failed = Math.max(0,checked-successful);
    const rows = keys.map(([key,label,description]) => ({
      label,description,count:lpDevNumeric(stats,key)
    }));
    const sum = rows.reduce((n,row) => n+row.count,0);
    const problems = rows.filter(row => row.count>0);
    const details = problems.length
      ? problems.map(row => '<div class="lp-dev-failure-reason">'+
        '<strong>'+escape(row.label)+' <span>'+row.count+'件</span></strong>'+
        '<p>'+escape(row.description)+'</p></div>').join('')
      : '<p class="hint">今回の手動確認ではページ取得の失敗は記録されていません。</p>';
    return '<section class="lp-dev-failure-report" aria-label="再確認の失敗理由">'+
      '<h4>🔎 取得できなかった理由</h4>'+
      '<p><strong>確認 '+checked+'件 ／ ページ取得成功 '+successful+
      '件 ／ 取得不成功 '+failed+'件</strong></p>'+
      '<div class="lp-dev-failure-list">'+details+'</div>'+
      (sum!==failed?'<p class="hint">※診断件数に不一致があります。集計処理の確認が必要です。</p>':'')+
      '<p class="hint">※上記はページ取得不成功の内訳で、重複しない集計です。'+
      '「公式イベント名が更新されなかった件数」とは別です。'+
      'イベント名・URLなどは集計データに含めません。</p></section>';
  }

  function lpDevReportMarkup(lastManual, lastRun) {
    if (!lastManual || !lastManual.completed_process_at) {
      return `<p class="hint">開発者ボタンによる再確認結果はまだありません。ボタンから実行し、GitHub Actionsの処理完了後に表示されます。</p>
      ${lastRun?.completed_process_at ? `<p class="hint">最新の自動処理：${escape(lpDevReportDate(lastRun.completed_process_at))}</p>` : ''}`;
    }
    const stats = lastManual.stats || {};
    const updates = lastManual.updates || {};
    const fields = [
      ['前回実行で選択した対象',lpDevNumeric(stats,'manual_selected')],
      ['実際にページ確認',lpDevNumeric(stats,'manual_attempted')],
      ['イベントページ取得成功',lpDevNumeric(stats,'manual_success')],
      ...(Object.hasOwn(stats,'manual_page_unconfirmed') ? [
        ['イベント本文を確認',lpDevNumeric(stats,'manual_page_event_confirmed')],
        ['イベントページと確認できず',lpDevNumeric(stats,'manual_page_unconfirmed')]
      ] : []),
      ['公式イベント名を検出',lpDevNumeric(stats,'manual_title_detected')],
      ['タイトル候補なし',lpDevNumeric(stats,'manual_title_no_candidates')],
      ['タイトル候補を未採用',lpDevNumeric(stats,'manual_title_rejected')],
      ...(Object.hasOwn(stats,'manual_title_site_common') ? [
        ['うちサイト共通名のみ',lpDevNumeric(stats,'manual_title_site_common')],
        ['うち候補が品質チェックを通過せず',lpDevNumeric(stats,'manual_title_filtered_all')],
        ['うち複数候補が競合',lpDevNumeric(stats,'manual_title_multiple_unresolved')],
        ['うち有効候補を確定できず',lpDevNumeric(stats,'manual_title_valid_unselected')]
      ] : []),
      ...(Object.hasOwn(stats,'manual_title_meta_template_cleaned') ? [
        ['公式ページのメタ情報を整形',lpDevNumeric(stats,'manual_title_meta_template_cleaned')],
        ['見出し・埋め込みデータの候補あり',lpDevNumeric(stats,'manual_title_heading_seen')],
        ...(Object.hasOwn(stats,'manual_title_dom_candidates') ? [
          ['イベント名専用要素の候補あり',lpDevNumeric(stats,'manual_title_dom_candidates')],
          ['ページ埋め込みデータの候補あり',lpDevNumeric(stats,'manual_title_state_candidates')]
        ] : []),
        ['省略されたタイトルを除外',lpDevNumeric(stats,'manual_title_truncated')],
        ...(Object.hasOwn(stats,'manual_title_truncated_tail') ? [
          ['末尾が省略された候補',lpDevNumeric(stats,'manual_title_truncated_tail')],
          ['途中に省略記号のある候補',lpDevNumeric(stats,'manual_title_truncated_inner')],
          ['文字化け候補',lpDevNumeric(stats,'manual_title_replacement_char')]
        ] : [])
      ] : []),
      ['タイトル取得のアクセス制限',lpDevNumeric(stats,'manual_title_access_blocked')],
      ['イベント名の更新',lpDevNumeric(stats,'manual_title_updated')],
      ['確認済み名称の補完',lpDevNumeric(stats,'manual_verified_titles_updated')],
      ['商品名の更新',lpDevNumeric(stats,'manual_product_updated')],
      ['応募日時の更新',lpDevNumeric(stats,'manual_deadline_updated')],
      ['店舗情報の更新',lpDevNumeric(stats,'manual_store_updated')],
      ['取得制限の検出',lpDevNumeric(stats,'manual_blocked')],
    ];
    const safeId = /^\d+$/.test(String(lastManual.run_id || '')) ? String(lastManual.run_id) : '';
    const runLink = safeId ? `<a href="https://github.com/ttttt-9554/pokeca-map/actions/runs/${safeId}" target="_blank" rel="noopener noreferrer">この実行をGitHubで確認 ↗</a>` : '';
    return `<p class="lp-dev-results-date"><strong>最終手動確認：</strong>${escape(lpDevReportDate(lastManual.completed_process_at))}</p>
      <div class="lp-dev-results-grid">${fields.map(([name,count]) => `<div class="lp-dev-result-cell"><span>${escape(name)}</span><strong>${Number.isSafeInteger(count) && count >= 0 ? count : 0}</strong></div>`).join('')}</div>
      ${lpDevFailureReasonsMarkup(stats)}
      <p class="hint">※「公式イベント名を検出」は更新件数とは異なります。取得できても既存名と同じ場合があります。</p>
      <p class="hint">※ 「イベントページと確認できず」は通信失敗と同義ではありません。HTTP応答があっても、イベント本文を確認できないページは正式名の自動反映に使いません。</p>
      <p class="hint">※ メタ情報の整形や見出し候補があっても、正式イベント名の検出・更新が成功したとは限りません。省略表示は採用せず、CSVには判定コードと件数だけを記録します。</p>
      <p class="hint">※これは上記の最終手動実行時の履歴です。「選択した対象」は現在の未解決件数ではありません。必要項目がそろった自動確認済みイベント、手動で解決済みの項目、応募終了・ページなしのイベントを候補から除外します。まだ不足情報がある場合のみ、確認成功後は7日以上、失敗後は24時間以上空けて再試行します。</p>
      <p class="hint">※手動で選んだイベントのみの集計です。ページ取得に成功した対象の差分を数えています。通常収集での全体データ整形は含めません。取得制限中は確認を停止します。</p>
      ${runLink}`;
  }

  // v21.40: Immediate feedback on manual result refresh, even when the
  // published JSON is unchanged or another request is already running.
  async function loadLotteryDevResults({manual = false} = {}) {
    const output = $('lpDevResultsContent');
    const state = $('lpDevResultsState');
    const button = $('lpDevResultsRefresh');
    if (!output || !state) return;

    if (!isDeveloper()) {
      if (manual) state.textContent = '⚠ 開発者としてログインしてください。';
      return;
    }
    if (lpDevReportLoading) {
      if (manual) {
        lpDevManualRefreshQueued = true;
        state.textContent = '⏳ 結果を取得中です。完了後に最新データを再確認します…';
        if (button) {
          button.disabled = true;
          button.textContent = '更新待ち…';
        }
      }
      return;
    }

    lpDevReportLoading = true;
    if (manual) {
      if (button) {
        button.disabled = true;
        button.textContent = '更新中…';
        button.setAttribute('aria-busy','true');
      }
      state.textContent = '🔄 最新の再確認結果を取得しています…';
    }
    const previousSignature = lpDevResultSignature;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let abortTimer = null;
    try {
      if (controller) abortTimer = setTimeout(() => controller.abort(), 15000);
      const response = await fetch(LP_DEV_RESULTS_URL + '?t=' + Date.now(), {
        cache:'no-store',
        signal: controller ? controller.signal : undefined
      });
      if (response.status === 404) {
        state.textContent = '結果ファイルはまだありません。GitHub Actionsの実行完了後に再度更新してください。';
        renderLpDevDailyGrowth(null);
        renderLpDevReviewProgress(null);
        output.replaceChildren();
        return;
      }
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const result = await response.json();
      if (!result || result.schema_version !== 1) throw new Error('結果データの形式が異なります');
      renderLpDevDailyGrowth(result.daily_additions);
      renderLpDevReviewProgress(result.review_progress);
      const lastManual = result.last_manual;
      if (lastManual?.run_id) lpDevLastSeenManualRun = String(lastManual.run_id);
      const signature = [
        lastManual?.run_id || '',
        lastManual?.completed_process_at || '',
        result.last_run?.run_id || '',
        result.last_run?.completed_process_at || '',
        result.daily_additions?.as_of || '',
        result.review_progress?.as_of || ''
      ].join('|');
      lpDevResultSignature = signature;

      const viewedAt = new Intl.DateTimeFormat('ja-JP',{
        timeZone:'Asia/Tokyo', hour:'2-digit',minute:'2-digit',second:'2-digit',
        hour12:false
      }).format(new Date());
      const same = previousSignature && previousSignature === signature;
      state.textContent = manual
        ? '✅ '+viewedAt+' に確認しました。'+
          (same?'公開結果は前回と同じです。GitHub Actions完了後に更新されます。':
            '公開結果を読み込みました。')
        : '結果を取得しました。';
      output.innerHTML = lpDevReportMarkup(lastManual, result.last_run);
      if (lpDevReportSince && lastManual?.completed_process_at) {
        const checkedAt = Date.parse(lastManual.completed_process_at);
        // Old reports must not be treated as this button press's result.
        const isNewRun = String(lastManual.run_id || '') !== lpDevWaitingPreviousRun;
        if (isNewRun && Number.isFinite(checkedAt) && checkedAt >= lpDevReportSince - 10000) {
          clearInterval(lpDevReportTimer);
          lpDevReportTimer = null;
          lpDevReportSince = 0;
          state.textContent = '✅ 今回の手動再確認の結果が反映されました（確認 '+viewedAt+'）。';
          loadLotteryEvents(true);
        }
      }
    } catch (error) {
      // Keep previously fetched results visible when a network check fails.
      state.textContent = error?.name === 'AbortError'
        ? '⚠ 読み込みが15秒を超えました。通信を確認してもう一度「結果を更新」を押してください。'
        : '⚠ 結果を取得できませんでした：'+(error?.message || '通信エラー');
      console.warn('再確認の結果取得エラー:',error);
    } finally {
      if (abortTimer) clearTimeout(abortTimer);
      lpDevReportLoading = false;
      if (button) {
        button.disabled = false;
        button.textContent = '結果を更新';
        button.removeAttribute('aria-busy');
      }
      if (lpDevManualRefreshQueued) {
        lpDevManualRefreshQueued = false;
        // Follow the user's explicit tap with a fresh no-cache request.
        queueMicrotask(() => loadLotteryDevResults({manual:true}));
      }
    }
  }

  function watchLotteryDevResults(startTime) {
    if (lpDevReportTimer) clearInterval(lpDevReportTimer);
    lpDevReportSince = startTime;
    lpDevWaitingPreviousRun = lpDevLastSeenManualRun;
    lpDevReportTimer = setInterval(() => {
      if (!isDeveloper() || Date.now() - lpDevReportSince > LP_DEV_REPORT_TIMEOUT_MS) {
        clearInterval(lpDevReportTimer);
        lpDevReportTimer = null;
        lpDevReportSince = 0;
        const state = $('lpDevResultsState');
        if (state && isDeveloper()) state.textContent = '反映待ちです。GitHub Actionsを確認するか、「結果を更新」を押してください。';
        return;
      }
      loadLotteryDevResults();
    }, LP_DEV_REPORT_POLL_MS);
  }


  // v21.24: The developer tab itself is an explicit on-demand refresh.
  // The previous dedicated button remains available for an explicit retry.
  // Both use the same JWT-protected Cloudflare Worker; never expose a PAT.
  async function requestLotteryDevRecheck({automatic = false} = {}) {
    const button = $('lpDevRecheckButton');
    const status = $('lpDevRecheckStatus');
    if (!button || !status || !isDeveloper()) return;
    // Do not dispatch a second workflow while the current request/run is pending.
    if (lpDevRecheckBusy || lpDevReportSince) {
      if (!automatic) status.textContent = 'すでに再確認中です。完了後にもう一度操作してください。';
      return;
    }
    if (!supabaseClient) {
      status.textContent = '開発者としてDiscordログインしてください。';
      return;
    }
    if (!automatic && !window.confirm('未解決の抽選イベントを最大12件、GitHub Actionsで再確認しますか？\n通常の自動収集は停止しません。')) return;
    lpDevRecheckBusy = true;
    button.disabled = true;
    button.textContent = 'GitHubに起動依頼中…';
    status.textContent = automatic
      ? '開発タブを開いたため、登録済み抽選の再確認を起動しています…'
      : 'ログインを検証し、確認処理を起動しています…';
    try {
      const {data, error} = await supabaseClient.auth.getSession();
      if (error || !data?.session?.access_token) throw new Error('ログイン情報が期限切れです。画面上部の「ログイン」ボタンでログインし直してください。');
      if (data.session.user?.id !== DEVELOPER_USER_ID) throw new Error('開発者権限を確認できません。');
      const response = await fetch(LP_DEV_RECHECK_API, {
        method: 'POST',
        mode: 'cors',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + data.session.access_token
        },
        body: JSON.stringify({batch: 12})
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || 'サーバー応答 HTTP ' + response.status);
      status.textContent = '✅ 再確認を起動しました。GitHub Actions完了後に結果を自動反映します。';
      watchLotteryDevResults(Date.now());
      loadLotteryDevResults();
    } catch (error) {
      status.textContent = '⚠ ' + (error?.message || '起動できませんでした。');
    } finally {
      lpDevRecheckBusy = false;
      button.disabled = false;
      button.textContent = '未解決の抽選を最大12件再確認';
    }
  }


  // v21.42: Developer-assisted corrections for event names the parser could
  // not verify. GitHub credentials are NEVER placed in a browser bundle.
  // Drafts stay on this device; approval happens by committing the exported
  // allowlisted CSV to the existing GitHub repository.
  const LP_MANUAL_DRAFT_KEY = 'pokeca-livepocket-title-fixes-v1';
  const LP_MANUAL_GITHUB_EDITOR =
    'https://github.com/ttttt-9554/pokeca-map/edit/main/livepocket_verified_titles.csv';
  const LP_MANUAL_REASONS = {
    event_page_unconfirmed:'イベント本文を確認できず',
    fetch_failed:'ページ取得を確認できず',
    title_candidates_rejected:'イベント名候補を採用できず',
    no_title_candidates:'イベント名候補なし',
    access_blocked:'アクセス制限・認証画面',
    wrong_event_url:'別のイベントURL',
    invalid_fetch_result:'確認データを取得できず'
  };
  let lpManualRows = [];
  let lpManualOriginal = [];
  let lpManualDrafts = {};
  let lpManualLoaded = false;
  let lpManualBusy = false;
  let lpManualEditing = '';

  // A proper quote-aware CSV reader: Japanese titles may contain commas or
  // quoted text. Invalid/missing columns must never be silently overwritten.
  function lpManualParseCsv(text) {
    const lines=[], row=[];
    let field='', quoted=false;
    const input=String(text||'').replace(/^\uFEFF/,'');
    for(let i=0;i<input.length;i++) {
      const c=input[i];
      if(quoted) {
        if(c==='"' && input[i+1]==='"'){field+='"';i++;}
        else if(c==='"'){quoted=false;}
        else field+=c;
      }else if(c==='"'){quoted=true;}
      else if(c===','){row.push(field);field='';}
      else if(c==='\n'){row.push(field);if(row.some(v=>v!==''))lines.push(row.slice());row.length=0;field='';}
      else if(c!=='\r'){field+=c;}
    }
    if(quoted)throw Error('CSVに閉じられていない引用符があります');
    if(field || row.length){row.push(field);lines.push(row.slice());}
    if(!lines.length)throw Error('CSVが空です');
    const head=lines.shift();
    if(new Set(head).size!==head.length)throw Error('CSV列名が重複しています');
    return {header:head,rows:lines.map(parts=>{
      const data={};
      head.forEach((name,index)=>{data[name]=parts[index]??'';});
      return data;
    })};
  }

  function lpManualCsvLine(values) {
    return values.map(value=>{
      const s=String(value??'');
      return /[",\r\n]/.test(s)?'"'+s.replace(/"/g,'""')+'"':s;
    }).join(',');
  }

  function lpManualValidTitle(value) {
    const title=String(value||'').replace(/\s+/g,' ').trim();
    if(title.length<5 || title.length>160 ||
       /(\.\.\.|…|https?:\/\/|[\uFFFD„<>]|\b(?:captcha|access denied|just a moment|403 forbidden|robot check)\b|アクセスが制限|チケット購入・予約・販売)/i.test(title) ||
       /[\x00-\x1F\x7F]/.test(title) ||
       /[-–—|｜]\s*(LivePocket(?:-Ticket-)?|ライヴポケット)\s*$/i.test(title) ||
       ['イベント','イベント情報','チケット','チケット情報','受付中'].includes(title)) return '';
    return title;
  }

  function lpManualValidUrl(url) {
    return /^https:\/\/livepocket\.jp\/e\/[a-zA-Z0-9_-]{4,64}$/.test(url||'');
  }

  function lpManualSaveDrafts() {
    try { localStorage.setItem(LP_MANUAL_DRAFT_KEY,JSON.stringify(lpManualDrafts)); }
    catch(error) { throw Error('端末に下書きを保存できません：'+(error?.message||error)); }
  }

  function lpManualInitUI() {
    if($('lpManualPanel'))return;
    const before=$('lpDevRecheckPanel');
    if(!before)return;
    const section=document.createElement('section');
    section.id='lpManualPanel';
    section.className='store-tools lp-dev-manual-panel';
    section.innerHTML='<h3>🛠️ 取得失敗イベントの手動修正</h3>'+
      '<p class="hint">自動取得できなかったイベントを一覧で確認し、公式ページ・公式画面のスクリーンショットから正式イベント名を入力できます。'+
      '開発者として「保存して反映」を押すとSupabaseへ保存され、全ユーザーの一覧へ反映されます。既存のCSVはバックアップ用に残します。</p>'+
      '<button type="button" id="lpManualLoad">失敗候補を読み込む</button>'+
      '<p id="lpManualStatus" class="hint" role="status" aria-live="polite">未読み込み</p>'+ 
      '<p id="lpManualFeedback" class="hint" role="status" aria-live="polite"></p>'+
      '<div id="lpManualList"></div>'+ 
      '<div id="lpManualResolved" class="lp-manual-resolved"></div>'+
      '<details id="lpManualExportLegacy" class="lp-manual-legacy">'+
      '<summary>旧方式：CSVバックアップ（通常は操作不要）</summary>'+
      '<div id="lpManualExport" hidden>'+
      '<p class="hint"><strong>修正CSVの確定</strong>：下書きに追加したものを、既存の承認済みイベント名を残して統合します。'+
      'GitHubへ反映するまでは公開データは変わりません。</p>'+
      '<div class="lp-manual-export-buttons">'+
      '<button type="button" id="lpManualCopy">GitHub用CSVをコピー</button>'+
      '<button type="button" id="lpManualDownload">CSVを保存</button></div>'+
      '<a href="'+LP_MANUAL_GITHUB_EDITOR+'" target="_blank" rel="noopener noreferrer">GitHubでCSVを編集 ↗</a>'+
      '<p class="hint">GitHubで <code>livepocket_verified_titles.csv</code> の内容を丸ごと置き換え、Commit changesを押してください。'+
      '次の収集処理で反映されます。GitHubの権限が必要です。</p></div></details>';
    before.after(section);
    const dialog=document.createElement('dialog');
    dialog.id='lpManualEditor';
    dialog.setAttribute('aria-label','失敗イベントの正式名称を手動修正');
    dialog.innerHTML='<h3 tabindex="-1" autofocus id="lpManualEditorTitle">正式イベント名の手動修正</h3>'+
      '<p id="lpManualEditorDescription" class="hint"></p>'+
      '<form id="lpManualForm">'+
      '<label>正式イベント名（5〜160文字）<textarea name="event_title" rows="4" maxlength="160" required placeholder="公式ページに実際に掲載されている正式名称"></textarea></label>'+
      '<label>確認できた証拠の種類<select name="evidence" required>'+
      '<option value="" selected disabled>選択してください</option>'+
      '<option value="official_page_viewed">同じURLの公式イベントページを確認</option>'+
      '<option value="official_screenshot_viewed">同じURLの公式画面スクリーンショットを確認</option></select></label>'+
      '<label class="lp-manual-consent"><input type="checkbox" name="confirmed" required>このイベントURLと正式名称が一致することを自分で確認しました</label>'+
      '<div class="lp-manual-export-buttons">'+
      '<button type="submit" class="primary">保存して全ユーザーに反映</button>'+
      '<button type="button" id="lpManualClose">閉じる</button>'+
      '<button type="button" id="lpManualRemoveDraft">下書きを削除</button></div>'+
      '<p id="lpManualEditorStatus" class="hint" role="status" aria-live="polite"></p></form>';
    document.body.append(dialog);
    try {
      const stored=JSON.parse(localStorage.getItem(LP_MANUAL_DRAFT_KEY)||'{}');
      if(stored && typeof stored==='object' && !Array.isArray(stored))lpManualDrafts=stored;
    }catch(ignore){}
    $('lpManualLoad').addEventListener('click',lpManualLoad);
    section.addEventListener('click',async event=>{
      const name=event.target.closest('button[data-manual-url]');
      if(name && section.contains(name)){lpManualOpen(name.dataset.manualUrl);return;}
      const button=event.target.closest('button[data-cloud-remove]');
      if(button && section.contains(button) && isDeveloper()) {
        const url=button.dataset.cloudRemove;
        if(!window.confirm('このイベントのクラウド修正を解除しますか？\n自動収集の元データが再び表示されます。'))return;
        button.disabled=true;
        try{
          await lpCloudRemove(url);
          lpManualRender();
          $('lpManualStatus').textContent='✅ クラウド修正を解除しました。';
        }catch(error){
          $('lpManualStatus').textContent='⚠ 解除できませんでした：'+(error?.message||error);
          button.disabled=false;
        }
      }
    });
    $('lpManualCopy').addEventListener('click',()=>lpManualExport('copy'));
    $('lpManualDownload').addEventListener('click',()=>lpManualExport('download'));
    $('lpManualClose').addEventListener('click',()=>dialog.close());
    $('lpManualRemoveDraft').addEventListener('click',()=>{
      if(!isDeveloper()||!lpManualEditing)return;
      delete lpManualDrafts[lpManualEditing];
      try{lpManualSaveDrafts();}catch(error){$('lpManualEditorStatus').textContent=error.message;return;}
      dialog.close();
      lpManualRender();
    });
    $('lpManualForm').addEventListener('submit',async event=>{
      event.preventDefault();
      if(!isDeveloper()||!lpManualValidUrl(lpManualEditing))return;
      const form=event.currentTarget,fd=new FormData(form);
      const title=lpManualValidTitle(fd.get('event_title'));
      const evidence=String(fd.get('evidence')||'');
      if(!title||!['official_page_viewed','official_screenshot_viewed'].includes(evidence)||
          fd.get('confirmed')!=='on'){
        $('lpManualEditorStatus').textContent='正式名称・証拠・確認チェックを見直してください。';
        return;
      }
      const url=lpManualEditing;
      const button=form.querySelector('button[type=submit]');
      button.disabled=true;button.textContent='クラウドに保存中…';
      $('lpManualEditorStatus').textContent='🔄 Supabaseへ保存しています…';
      try{
        await lpCloudSave({
          event_url:url,resolution:'title',event_title:title,
          reason:null,evidence
        });
        // Local drafts must not be exported again after successful publishing.
        delete lpManualDrafts[url];
        try{lpManualSaveDrafts();}catch(ignore){}
        $('lpManualEditor').close();
        lpManualRender();
        $('lpManualFeedback').textContent='✅ 正式イベント名を保存しました。エラー一覧から対応済みに移動しました。';
      }catch(error){
        $('lpManualEditorStatus').textContent='⚠ 保存できませんでした：'+(error?.message||error)+
          '。入力内容は残っています。Supabase設定を確認してください。';
      }finally{
        button.disabled=false;button.textContent='保存して全ユーザーに反映';
      }
    });
    dialog.addEventListener('click',event=>{if(event.target===dialog)dialog.close();});
  }

  async function lpManualLoad() {
    if(!isDeveloper())return;
    if(lpManualBusy)return;
    lpManualBusy=true;
    const btn=$('lpManualLoad'),status=$('lpManualStatus');
    btn.disabled=true;
    btn.textContent='読込中…';
    status.textContent='🔄 失敗候補と現在の承認済み修正を取得しています…';
    try {
      // Pull effective published AND administrator-corrected deadlines.
      // Never put an already fixed/expired event back into the manual queue
      // just because the browser has a stale public JSON or Supabase cache.
      await loadLotteryEvents();
      if(!await lpCardRefresh(true))
        throw Error('管理者の応募締切修正を確認できません：'+lpCardError);
      const suffix='?v='+Date.now();
      const [failed,approved] = await Promise.all([
        fetch('./livepocket_content_checks.csv'+suffix,{cache:'no-store'}),
        fetch('./livepocket_verified_titles.csv'+suffix,{cache:'no-store'})
      ]);
      if(!failed.ok||!approved.ok)throw Error('CSV取得 HTTP '+failed.status+'/'+approved.status);
      const source=lpManualParseCsv(await failed.text());
      const verified=lpManualParseCsv(await approved.text());
      for(const column of ['url','title_diagnostic_reason','event_title','title_diagnostic_checked_at']) {
        if(!source.header.includes(column))throw Error('抽選チェックCSVに列がありません：'+column);
      }
      for(const column of ['url','event_title','evidence','approved']) {
        if(!verified.header.includes(column))throw Error('承認済みCSVに列がありません：'+column);
      }
      lpManualOriginal=verified.rows;
      const done=new Set(verified.rows.filter(x=>x.approved==='yes').map(x=>x.url));
      const now=Date.now();
      lpManualRows=source.rows.filter(row=>
        lpManualValidUrl(row.url) &&
        !lpApplicationExpired(row.url,row.application_end_at,now) &&
        Object.hasOwn(LP_MANUAL_REASONS,row.title_diagnostic_reason||'') &&
        !done.has(row.url) &&
        !['v21_9_official_exact_url_title','v21_13_verified_manual_exact_url'].includes(row.title_source||'')
      ).sort((a,b)=>String(b.title_diagnostic_checked_at).localeCompare(String(a.title_diagnostic_checked_at)));
      await lpCloudRefresh(true);
      const loadedUrls=new Set(lpManualRows.map(row=>row.url));
      for(const record of lpCloudOverrides.values()) {
        if(!loadedUrls.has(record.event_url)){
          lpManualRows.push({url:record.event_url,event_title:record.event_title||'',
            title_diagnostic_reason:'fetch_failed',title_diagnostic_checked_at:record.updated_at||''});
          loadedUrls.add(record.event_url);
        }
      }
      lpManualLoaded=true;
      lpManualRender();
      await lpMissingLoad();
    }catch(error) {
      status.textContent='⚠ 失敗候補を読み込めませんでした：'+(error?.message||error);
    }finally {
      btn.disabled=false;
      btn.textContent='失敗候補を再読み込み';
      lpManualBusy=false;
    }
  }

  // v21.45: keep an editable "対応済み" area separate from unresolved failures.
  // Do not interpret a local title draft as already published. A local
  // "pending" decision is handled separately from public corrections.
  function lpManualRender() {
    if(!isDeveloper())return;
    const list=$('lpManualList'),status=$('lpManualStatus');
    const resolved=$('lpManualResolved');
    if(!list||!status)return;
    const validDrafts=Object.entries(lpManualDrafts).filter(([url,data])=>
      lpManualValidUrl(url)&&lpManualValidTitle(data?.event_title)&&
      ['official_page_viewed','official_screenshot_viewed'].includes(data?.evidence));
    $('lpManualExport').hidden=validDrafts.length===0||!lpManualLoaded;
    // CSV export remains a legacy backup option, not the primary save flow.
    const missingExport=$('lpMissingExport');
    if(missingExport){
      const eligible=new Set(lpManualRows.map(x=>x.url));
      missingExport.hidden=!(lpMissingLoaded&&Object.entries(lpMissingDrafts)
        .some(([url,draft])=>eligible.has(url)&&
          (Object.hasOwn(LP_MISSING_EVIDENCE,draft?.reason)||
          (draft?.reason==='clear'&&lpMissingOriginal.some(x=>x.url===url&&x.approved==='yes')))));
    }
    if(!lpManualLoaded) {
      status.textContent='未読み込み（端末内の下書き '+validDrafts.length+'件）';
      return;
    }
    const byUrl=new Map();
    for(const row of lpManualRows)if(lpManualValidUrl(row.url))byUrl.set(row.url,row);
    // Old CSV registrations are considered resolved. Keep them accessible.
    for(const row of lpManualOriginal)if(row.approved==='yes'&&lpManualValidUrl(row.url)&&!byUrl.has(row.url)){
      const v={url:row.url,event_title:row.event_title||'',title_diagnostic_reason:'',title_diagnostic_checked_at:''};
      byUrl.set(row.url,v);lpManualRows.push(v);
    }
    for(const [url,draft] of Object.entries(lpMissingDrafts)){
      if(draft?.reason==='pending'&&lpManualValidUrl(url)&&!byUrl.has(url)){
        const v={url,event_title:'判断保留のイベント',title_diagnostic_reason:'fetch_failed'};
        byUrl.set(url,v);lpManualRows.push(v);
      }
    }
    const doneTitles=new Set(lpManualOriginal.filter(x=>x.approved==='yes').map(x=>x.url));
    const doneMissing=new Set(lpMissingOriginal.filter(x=>x.approved==='yes').map(x=>x.url));
    const finished=[],pending=[],unresolved=[];
    let excludedClosed=0;
    const now=Date.now();
    for(const row of byUrl.values()){
      const override=lpCloudOverrides.get(row.url);
      const onHold=lpMissingDrafts[row.url]?.reason==='pending';
      const card=lpCardOverrides.get(row.url);
      const manuallyFixed=card?.edited_fields?.includes('event_title')&&
        lpManualValidTitle(lotteryItems.find(x=>x.url===row.url)?.event_title);
      if(override||card?.review_complete||manuallyFixed||
         doneTitles.has(row.url)||doneMissing.has(row.url))finished.push(row);
      else if(lpApplicationExpired(row.url,row.application_end_at,now))excludedClosed++;
      else if(onHold)pending.push(row);
      else unresolved.push(row);
    }
    const cloudError=!lpCloudReady?' ⚠ クラウド未接続：'+(lpCloudError||'Supabase設定を確認'):''; 
    status.textContent='要確認 '+unresolved.length+'件 ／ 対応済み '+finished.length+
      '件 ／ 保留 '+pending.length+'件'+
      (excludedClosed?' ／ 応募終了で確認不要 '+excludedClosed+'件':'')+cloudError;
    list.innerHTML=unresolved.length?unresolved.slice(0,100).map(row=>{
      const draft=lpManualDrafts[row.url];
      const reason=LP_MANUAL_REASONS[row.title_diagnostic_reason]||'手動確認が必要';
      const title=(row.event_title||row.store_name||'イベント名未確認').slice(0,150);
      const checked=row.title_diagnostic_checked_at?lpDevReportDate(row.title_diagnostic_checked_at):'不明';
      return '<div class="lp-manual-row"><div><strong>'+escape(title)+'</strong>'+
        '<p>'+escape(reason)+' ／ 確認：'+escape(checked)+'</p>'+
        (draft?'<p class="lp-manual-ready">📝 入力中：'+escape(draft.event_title)+'</p>':'')+
        '<a href="'+escape(row.url)+'" target="_blank" rel="noopener noreferrer">公式ページを確認 ↗</a>'+
        '</div><div class="lp-manual-row-actions">'+
        '<button type="button" data-manual-url="'+escape(row.url)+'">名前を修正</button>'+
        '<button type="button" data-missing-url="'+escape(row.url)+'">ページなし・保留</button></div></div>';
    }).join('')+(unresolved.length>100?'<p class="hint">先頭100件を表示しています。</p>':'')
      :'<p class="hint">✅ 現在のエラーリストに未対応の候補はありません。</p>';
    if(resolved) {
      const renderResolved=(row,onHold)=>{
        const cloud=lpCloudOverrides.get(row.url);
        const savedTitle=cloud?.resolution==='title'?cloud.event_title:
          lpManualOriginal.find(x=>x.url===row.url&&x.approved==='yes')?.event_title;
        const originalReason=lpMissingOriginal.find(x=>x.url===row.url&&x.approved==='yes')?.reason;
        const state=onHold?'⏳ 判断保留（このiPhoneのみ）':
          cloud?.resolution==='unavailable'?'🚫 ページなし（公開済み）':
          cloud?.resolution==='active'?'✅ ページ復旧（公開済み）':
          cloud?.resolution==='title'?'✅ イベント名修正（公開済み）':
          doneMissing.has(row.url)?'🚫 ページなし（CSV登録済み）':
          '✅ イベント名修正（CSV登録済み）';
        return '<div class="lp-manual-row"><div>'+
          '<strong>'+escape(savedTitle||row.event_title||row.url)+'</strong>'+
          '<p>'+escape(state)+'</p>'+
          (originalReason&&!cloud?'<p>以前の記録：'+escape(LP_MISSING_LABELS[originalReason]||originalReason)+'</p>':'')+
          '<a href="'+escape(row.url)+'" target="_blank" rel="noopener noreferrer">公式ページ ↗</a>'+
          '</div><div class="lp-manual-row-actions">'+
          '<button type="button" data-manual-url="'+escape(row.url)+'">名称を編集</button>'+
          '<button type="button" data-missing-url="'+escape(row.url)+'">状態を編集</button>'+
          (cloud?'<button type="button" data-cloud-remove="'+escape(row.url)+'">修正を解除</button>':'')+
          '</div></div>';
      };
      const records=[...finished.map(row=>renderResolved(row,false)),
        ...pending.map(row=>renderResolved(row,true))];
      // v21.46: Fold resolved entries initially and preserve the opened state
      // whenever the list re-renders during a background refresh or save.
      const wasExpanded=resolved.querySelector('details.lp-manual-fold')?.open===true;
      resolved.innerHTML='<details class="lp-manual-fold">'+
        '<summary class="lp-manual-fold-summary">'+
          '<span class="lp-manual-fold-label">✅ 対応済み・判断保留</span>'+
          '<span class="lp-manual-fold-count">'+records.length+'件</span>'+
          '<span class="lp-manual-fold-chevron" aria-hidden="true"></span>'+
        '</summary>'+
        '<div class="lp-manual-fold-content">'+
          '<p class="hint">保存した項目は上のエラー一覧に出ません。ここから編集・解除できます。</p>'+
          (records.length?records.join(''):'<p class="hint">まだ対応済みの記録はありません。</p>')+
        '</div></details>';
      if(wasExpanded)resolved.querySelector('details.lp-manual-fold').open=true;
    }
  }

  function lpManualOpen(url) {
    if(!isDeveloper()||!lpManualLoaded||!lpManualRows.some(row=>row.url===url))return;
    const dialog=$('lpManualEditor');
    lpManualEditing=url;
    const row=lpManualRows.find(record=>record.url===url);
    const draft=lpManualDrafts[url];
    $('lpManualEditorDescription').textContent=
      '対象：'+url+' ／ 現在の候補：'+(row.event_title||'未確認')+
      '。公式ページを開き、表示される名称をそのまま入力してください。';
    const form=$('lpManualForm');
    form.reset();
    const cloud=lpCloudOverrides.get(url);
    form.elements.namedItem('event_title').value=draft?.event_title||
      (cloud?.resolution==='title'?cloud.event_title:'')||'';
    form.elements.namedItem('evidence').value=draft?.evidence||
      (cloud?.resolution==='title'?cloud.evidence:'')||'';
    form.elements.namedItem('confirmed').checked=false;
    $('lpManualEditorStatus').textContent='';
    $('lpManualRemoveDraft').hidden=!draft;
    dialog.showModal();
    $('lpManualEditorTitle').focus({preventScroll:true});
  }

  function lpManualBuildCsv() {
    if(!lpManualLoaded)throw Error('先に失敗候補を読み込んでください');
    const map=new Map();
    for(const row of lpManualOriginal) {
      if(lpManualValidUrl(row.url))map.set(row.url,{
        url:row.url,event_title:row.event_title,evidence:row.evidence,approved:row.approved
      });
    }
    const eligible=new Set(lpManualRows.map(row=>row.url));
    let additions=0;
    for(const [url,fix] of Object.entries(lpManualDrafts)) {
      if(!eligible.has(url) || !lpManualValidUrl(url))continue;
      const title=lpManualValidTitle(fix?.event_title);
      if(!title || !['official_page_viewed','official_screenshot_viewed'].includes(fix?.evidence))continue;
      // Do not override previously approved independent claims in the CSV.
      if(map.has(url)&&map.get(url).approved==='yes')continue;
      map.set(url,{url,event_title:title,evidence:fix.evidence,approved:'yes'});
      additions++;
    }
    if(additions===0)throw Error('出力する新しい修正下書きがありません');
    const header=['url','event_title','evidence','approved'];
    return {total:additions,text:[lpManualCsvLine(header),
      ...Array.from(map.values(), row=>lpManualCsvLine(header.map(key=>row[key]||'')))
    ].join('\r\n')+'\r\n'};
  }

  async function lpManualExport(mode) {
    if(!isDeveloper())return;
    const status=$('lpManualStatus');
    let csv;
    try{csv=lpManualBuildCsv();}
    catch(error){status.textContent='⚠ '+error.message;return;}
    if(mode==='copy') {
      try {
        if(navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(csv.text);
        }else{
          const area=document.createElement('textarea');
          area.value=csv.text;area.style.position='fixed';area.style.opacity='0';
          document.body.append(area);area.select();
          const ok=document.execCommand('copy');area.remove();
          if(!ok)throw Error('このiPhoneでコピーできません');
        }
        status.textContent='✅ '+csv.total+'件の修正を含むCSVをコピーしました。GitHubで貼り付けてCommitしてください。';
      }catch(error){status.textContent='⚠ コピーできませんでした。CSVを保存するボタンをお試しください。';}
    }else{
      const blob=new Blob(['\uFEFF'+csv.text],{type:'text/csv;charset=utf-8'});
      const url=URL.createObjectURL(blob);
      const link=document.createElement('a');
      link.href=url;link.download='livepocket_verified_titles.csv';
      document.body.append(link);link.click();link.remove();
      setTimeout(()=>URL.revokeObjectURL(url),2000);
      status.textContent='✅ '+csv.total+'件の修正CSVを作成しました。GitHubへファイルを反映してください。';
    }
  }


  // v21.44: A page that is confirmed absent has a different meaning from
  // a title extraction failure or a transient browser/connection problem.
  // Nothing is deleted. The only published action is via a reviewed GitHub CSV.
  const LP_MISSING_DRAFT_KEY='pokeca-livepocket-page-status-v1';
  const LP_MISSING_CSV_EDITOR=
    'https://github.com/ttttt-9554/pokeca-map/edit/main/livepocket_verified_unavailable.csv';
  const LP_MISSING_EVIDENCE={
    not_found_404_410:'observed_404_410',
    official_removed_notice:'official_notice_viewed'
  };
  const LP_MISSING_LABELS={
    not_found_404_410:'404／410（ページが見つからない・削除済み）',
    official_removed_notice:'公式ページに削除・非公開の案内あり',
    pending:'判定保留（通信エラー・ログイン・確認画面など）',
    clear:'ページの復旧を確認・登録解除'
  };
  let lpMissingLoaded=false,lpMissingOriginal=[],lpMissingDrafts={};
  let lpMissingEditing='';

  function lpMissingInitUI() {
    if($('lpMissingPanel'))return;
    const manual=$('lpManualPanel');
    if(!manual)return;
    const pane=document.createElement('section');
    pane.id='lpMissingPanel';
    pane.innerHTML='<h4>🚫 ページなし・再確認待ちの管理</h4>'+
      '<p class="hint">ページが消えた場合は404／410や公式の削除案内を確認して記録します。'+
      '通信失敗・ログイン画面・アクセス制限だけの場合は「判断保留」にしてください。'+
      'ページが復旧した場合は登録解除できます。イベント・応募履歴は削除されません。</p>'+
      '<p id="lpMissingStatus" class="hint" role="status" aria-live="polite">候補一覧の読込後に使えます。</p>'+
      '<details class="lp-manual-legacy"><summary>旧方式：ページ状態CSVバックアップ</summary>'+
      '<div id="lpMissingExport" hidden>'+
      '<div class="lp-manual-export-buttons">'+
      '<button type="button" id="lpMissingCopy">ページ状態CSVをコピー</button>'+
      '<button type="button" id="lpMissingDownload">ページ状態CSVを保存</button></div>'+
      '<a href="'+LP_MISSING_CSV_EDITOR+'" target="_blank" rel="noopener noreferrer">GitHubでページ状態CSVを編集 ↗</a>'+
      '<p class="hint">ファイル名：livepocket_verified_unavailable.csv。'+
      '既存の確認記録を残して統合した内容です。GitHubに貼り付けてCommitすると、次の収集処理で反映されます。'+
      '誤って登録した場合も「ページの復旧を確認」を選んで再出力できます。</p></div></details>';
    manual.append(pane);
    const dialog=document.createElement('dialog');
    dialog.id='lpMissingDialog';
    dialog.setAttribute('aria-label','LivePocketのページ状態を手動確認');
    dialog.innerHTML='<h3 id="lpMissingHeading" tabindex="-1" autofocus>公式ページの状態を記録</h3>'+
      '<p id="lpMissingDescription" class="hint"></p>'+
      '<form id="lpMissingForm">'+
      '<label>公式ページを確認した結果<select name="reason" required>'+
      '<option value="" selected disabled>選択してください</option>'+
      '<option value="not_found_404_410">404／410 と確認した</option>'+
      '<option value="official_removed_notice">公式の削除・非公開案内を確認した</option>'+
      '<option value="pending">一時的に開けない・不明（判断保留）</option>'+
      '<option value="clear">ページが復旧した（登録解除）</option></select></label>'+
      '<p class="hint">※アクセス制限や通信エラーのみで「ページなし」と確定しないでください。'+
      '「判断保留」はiPhone内のメモだけで、公開一覧には反映しません。</p>'+
      '<label class="lp-manual-consent">'+
      '<input type="checkbox" name="checked" required>'+
      '<span>このイベントURLを実際に確認し、選択した結果であることを確認しました</span></label>'+
      '<div class="lp-manual-export-buttons">'+
      '<button type="submit" class="primary">保存して反映</button>'+
      '<button type="button" id="lpMissingClose">閉じる</button>'+
      '<button type="button" id="lpMissingRemoveDraft">下書きを削除</button></div>'+
      '<p id="lpMissingEditorStatus" class="hint" role="status" aria-live="polite"></p></form>';
    document.body.append(dialog);
    try {
      const saved=JSON.parse(localStorage.getItem(LP_MISSING_DRAFT_KEY)||'{}');
      if(saved && typeof saved==='object'&&!Array.isArray(saved))lpMissingDrafts=saved;
    }catch(ignore){}
    manual.addEventListener('click',e=>{
      const btn=e.target.closest('button[data-missing-url]');
      if(btn&&manual.contains(btn))lpMissingOpen(btn.dataset.missingUrl);
    });
    $('lpMissingClose').addEventListener('click',()=>dialog.close());
    $('lpMissingRemoveDraft').addEventListener('click',()=>{
      if(!isDeveloper()||!lpMissingEditing)return;
      const old=lpMissingDrafts[lpMissingEditing];
      delete lpMissingDrafts[lpMissingEditing];
      try{lpMissingSave();}catch(error){
        if(old)lpMissingDrafts[lpMissingEditing]=old;
        $('lpMissingEditorStatus').textContent=error.message;return;
      }
      dialog.close();lpManualRender();
    });
    $('lpMissingForm').addEventListener('submit',async event=>{
      event.preventDefault();
      if(!isDeveloper()||!lpManualValidUrl(lpMissingEditing))return;
      const form=event.currentTarget,fd=new FormData(form);
      const reason=String(fd.get('reason')||'');
      if(!Object.hasOwn(LP_MISSING_LABELS,reason)||fd.get('checked')!=='on'){
        $('lpMissingEditorStatus').textContent='ページの確認結果と確認チェックを選択してください。';
        return;
      }
      const url=lpMissingEditing,button=form.querySelector('button[type=submit]');
      button.disabled=true;button.textContent='保存中…';
      $('lpMissingEditorStatus').textContent='🔄 確認結果を保存しています…';
      try{
        if(reason==='pending') {
          // Transient failures remain private on this device, not public.
          const previous=lpMissingDrafts[url];
          lpMissingDrafts[url]={reason:'pending'};
          try{lpMissingSave();}catch(error){
            if(previous)lpMissingDrafts[url]=previous;
            else delete lpMissingDrafts[url];
            throw error;
          }
        }else{
          const isUnavailable=Object.hasOwn(LP_MISSING_EVIDENCE,reason);
          await lpCloudSave({
            event_url:url,
            resolution:isUnavailable?'unavailable':'active',
            event_title:null,
            reason:isUnavailable?reason:null,
            evidence:isUnavailable?LP_MISSING_EVIDENCE[reason]:'official_page_reopened'
          });
          // Cloud-confirmed rows must not linger as old local CSV drafts.
          delete lpMissingDrafts[url];
          try{lpMissingSave();}catch(ignore){}
        }
        $('lpMissingDialog').close();
        lpManualRender();
        $('lpMissingStatus').textContent=reason==='pending'
          ? '✅ 判断保留として端末内に保存しました。エラー一覧から移動しました（全ユーザーには非公開）。'
          : '✅ ページ状態をSupabaseに保存しました。全ユーザーの一覧に反映されます。';
      }catch(error){
        $('lpMissingEditorStatus').textContent='⚠ 保存できませんでした：'+
          (error?.message||error)+'。入力内容はそのまま残っています。';
      }finally{
        button.disabled=false;button.textContent='保存して反映';
      }
    });
    $('lpMissingCopy').addEventListener('click',()=>lpMissingExportCsv('copy'));
    $('lpMissingDownload').addEventListener('click',()=>lpMissingExportCsv('download'));
  }

  function lpMissingSave() {
    try{localStorage.setItem(LP_MISSING_DRAFT_KEY,JSON.stringify(lpMissingDrafts));}
    catch(e){throw Error('端末に保存できません：'+(e?.message||e));}
  }

  async function lpMissingLoad() {
    if(!isDeveloper())return;
    const status=$('lpMissingStatus');
    try{
      const response=await fetch('./livepocket_verified_unavailable.csv?v='+Date.now(),{cache:'no-store'});
      if(!response.ok)throw Error('HTTP '+response.status);
      const parsed=lpManualParseCsv(await response.text());
      for(const column of ['url','reason','evidence','approved'])
        if(!parsed.header.includes(column))throw Error('ページ状態CSVに列がありません：'+column);
      lpMissingOriginal=parsed.rows;
      // Keep previously marked URLs editable, even if their failure reason
      // disappeared after the last recheck. A developer can revoke a report.
      const known=new Set(lpManualRows.map(row=>row.url));
      for(const row of parsed.rows){
        if(row.approved==='yes' && lpManualValidUrl(row.url) && !known.has(row.url)){
          lpManualRows.push({url:row.url,event_title:'以前ページなしと確認したイベント',
            title_diagnostic_reason:'fetch_failed',title_diagnostic_checked_at:''});
          known.add(row.url);
        }
      }
      lpMissingLoaded=true;
      status.textContent='✅ ページなし確認記録 '+parsed.rows.filter(x=>x.approved==='yes').length+'件を取得';
      lpManualRender();
    }catch(e){
      lpMissingLoaded=false;
      status.textContent='⚠ ページ状態CSVの取得に失敗：'+(e?.message||e);
      lpManualRender();
    }
  }

  function lpMissingRowInfo(url) {
    const draft=lpMissingDrafts[url];
    const original=lpMissingOriginal.find(row=>row.url===url&&row.approved==='yes');
    if(draft && LP_MISSING_LABELS[draft.reason]){
      const published=draft.reason!=='pending';
      return '<p class="lp-manual-ready">'+
        (published?'📝 ページ状態の下書き：':'⏳ 端末内の保留：')+
        escape(LP_MISSING_LABELS[draft.reason])+'</p>';
    }
    return original ? '<p class="lp-manual-ready">🚫 公開済み：'+
      escape(LP_MISSING_LABELS[original.reason]||'ページなし')+'</p>':'';
  }

  function lpMissingOpen(url) {
    if(!isDeveloper()||!lpManualLoaded||!lpMissingLoaded||
       !lpManualRows.some(row=>row.url===url)) {
      const status=$('lpMissingStatus');
      if(status)status.textContent='⚠ 先に失敗候補を読み込み、ページ状態CSVの取得完了を待ってください。';
      return;
    }
    lpMissingEditing=url;
    const draft=lpMissingDrafts[url];
    const original=lpMissingOriginal.find(row=>row.url===url&&row.approved==='yes');
    $('lpMissingDescription').textContent=
      '対象：'+url+'。公式ページを開いてから状態を選択してください。'+
      (original?' 現在「'+(LP_MISSING_LABELS[original.reason]||'ページなし')+'」で登録されています。':'');
    const form=$('lpMissingForm');
    form.reset();
    const cloud=lpCloudOverrides.get(url);
    form.elements.namedItem('reason').value=draft?.reason||
      (cloud?.resolution==='unavailable'?cloud.reason:
       cloud?.resolution==='active'?'clear':'');
    form.elements.namedItem('checked').checked=false;
    $('lpMissingRemoveDraft').hidden=!draft;
    $('lpMissingEditorStatus').textContent='';
    $('lpMissingDialog').showModal();
    $('lpMissingHeading').focus({preventScroll:true});
  }

  function lpMissingBuildCsv() {
    if(!lpMissingLoaded||!lpManualLoaded)throw Error('先に失敗候補を読み込んでください');
    const entries=new Map();
    for(const row of lpMissingOriginal)if(lpManualValidUrl(row.url))
      entries.set(row.url,{url:row.url,reason:row.reason,evidence:row.evidence,approved:row.approved});
    const eligible=new Set(lpManualRows.map(row=>row.url));
    let changed=0;
    for(const [url,draft] of Object.entries(lpMissingDrafts)){
      if(!eligible.has(url)||!lpManualValidUrl(url))continue;
      const reason=draft?.reason;
      if(reason==='pending')continue; // local reminder only
      if(reason==='clear'){
        if(entries.has(url)){entries.delete(url);changed++;}
      }else if(Object.hasOwn(LP_MISSING_EVIDENCE,reason)){
        const entry={url,reason,evidence:LP_MISSING_EVIDENCE[reason],approved:'yes'};
        if(JSON.stringify(entries.get(url))!==JSON.stringify(entry)){
          entries.set(url,entry);changed++;
        }
      }
    }
    if(!changed)throw Error('公開用CSVに反映できる変更がありません（判断保留は端末のみ保存します）。');
    const fields=['url','reason','evidence','approved'];
    const body=[lpManualCsvLine(fields),...Array.from(entries.values(),row=>
      lpManualCsvLine(fields.map(key=>row[key]||'')))].join('\r\n')+'\r\n';
    return {text:body,total:changed};
  }

  async function lpMissingExportCsv(mode) {
    if(!isDeveloper())return;
    const status=$('lpMissingStatus');
    let result;
    try{result=lpMissingBuildCsv();}catch(e){status.textContent='⚠ '+e.message;return;}
    if(mode==='copy'){
      try{
        if(!navigator.clipboard?.writeText)throw Error('コピー非対応');
        await navigator.clipboard.writeText(result.text);
        status.textContent='✅ ページ状態の変更 '+result.total+
          '件を含むCSVをコピーしました。GitHubの該当CSVに貼り付けて保存してください。';
      }catch(e){status.textContent='⚠ コピーできません。CSVを保存してGitHubへ反映してください。';}
    }else{
      const blob=new Blob(['\uFEFF'+result.text],{type:'text/csv;charset=utf-8'});
      const target=URL.createObjectURL(blob),link=document.createElement('a');
      link.href=target;link.download='livepocket_verified_unavailable.csv';
      document.body.append(link);link.click();link.remove();
      setTimeout(()=>URL.revokeObjectURL(target),2000);
      status.textContent='✅ ページ状態CSVを保存しました。GitHubへ反映してください。';
    }
  }


  // v21.52: An official page confirmed removed is also a resolution for
  // an unknown region, recorded in the existing event status override table.
  let lpLocationListLoaded=false, lpLocationPageEditing='';

  // Keep the original catalog row for audit/edit history, but judge whether
  // a location is still unresolved from the effective user-visible card.
  // Administrator corrections in Supabase are not written back to public JSON.
  function lpLocationEffective(base){
    return lotteryItems.find(item=>item.url===base.url)||base;
  }

  function lpLocationBaseList(){
    return lotteryBaseItems.filter(base=>base&&isLivePocketEventUrl(base.url)&&
      lpCardOverrides.get(base.url)?.is_hidden!==true&&
      (!Array.isArray(base.stores)||base.stores.length<=1)&&
      (!Array.isArray(lpLocationEffective(base).stores)||
       lpLocationEffective(base).stores.length<=1));
  }

  function lpLocationNeedsManualReview(base){
    const current=lpLocationEffective(base);
    return !lotteryStoreEntries(current).length||!lotteryPrefectures(current).length;
  }

  function lpLocationPageMissing(base){
    return lpLocationEffective(base).manual_page_unavailable===true;
  }

  function lpLocationInitUI(){
    if($('lpLocationPanel'))return;
    const previous=$('lpManualPanel');
    if(!previous)return;
    const panel=document.createElement('section');
    panel.id='lpLocationPanel';
    panel.className='store-tools lp-dev-location-panel';
    panel.innerHTML='<h3>📍 店舗・地域未確認の手動修正</h3>'+
      '<p class="hint">店舗名・都道府県は別々に確認・保存できます。'+
      '正式名称や地域は公式イベントページ・公式案内で確認してください。'+
      '地域不明のイベントの公式ページが削除された場合は「ページなしを記録」を利用できます。'+
      '「保存して反映」で全ユーザーの抽選一覧に適用し、自動取得では上書きされません。'+
      '複数店舗イベントは誤った一括上書きを防ぐため対象外です。</p>'+
      '<button type="button" id="lpLocationLoad">店舗・地域未確認を読み込む</button>'+
      '<p id="lpLocationStatus" class="hint" role="status" aria-live="polite">未読み込み</p>'+
      '<p id="lpLocationFeedback" class="hint" role="status" aria-live="polite"></p>'+
      '<div id="lpLocationFilters" class="lp-location-filter" hidden>'+
        '<label for="lpLocationQuery">イベント・店舗・URLで検索</label>'+
        '<input id="lpLocationQuery" type="search" placeholder="イベント名や店舗名を検索" autocomplete="off">'+
        '<label for="lpLocationKind">未確認の項目</label>'+
        '<select id="lpLocationKind">'+
          '<option value="all">店舗・地域のすべて</option>'+
          '<option value="store">店舗名が未確認</option>'+
          '<option value="area">都道府県が未確認</option>'+
        '</select>'+
      '</div>'+
      '<div id="lpLocationList"></div>'+
      '<div id="lpLocationResolved"></div>';
    previous.after(panel);
    const dialog=document.createElement('dialog');
    dialog.id='lpLocationDialog';
    dialog.setAttribute('aria-label','抽選イベントの店舗・地域を手動修正');
    dialog.innerHTML='<h3 tabindex="-1" id="lpLocationDialogTitle">店舗名・都道府県を確認</h3>'+
      '<p id="lpLocationDescription" class="hint"></p>'+
      '<form id="lpLocationForm">'+
      '<label>確認できた店舗名（省略可）'+
        '<input type="text" name="store_name" maxlength="160" placeholder="例：○○カードショップ △△店" autocomplete="off"></label>'+
      '<label>確認できた地域（都道府県・全国／省略可）'+
        '<select name="prefecture"><option value="">未確認・変更しない</option>'+
          '<option value="'+LP_NATIONWIDE+'">🌏 全国（すべての都道府県で表示）</option>'+
          LP_PREFECTURES.map(p=>'<option value="'+escape(p)+'">'+escape(p)+'</option>').join('')+
        '</select></label>'+
      '<p class="hint">※「全国」で保存すると、抽選一覧では47都道府県のどの絞り込みにも表示されます。'+
        'どちらか1項目以上入力してください。空欄の項目は自動収集の値を維持します。'+
        '既存の修正を消す場合は一覧から「修正を解除」を押してください。</p>'+
      '<label>公式情報を確認した方法'+
        '<select name="evidence" required>'+
        '<option value="" disabled selected>選択してください</option>'+
        '<option value="official_page_viewed">同じURLのLivePocketイベントページ</option>'+
        '<option value="official_screenshot_viewed">公式イベントページのスクリーンショット</option>'+
        '<option value="official_store_notice_viewed">店舗公式のお知らせ・案内</option>'+
        '</select></label>'+
      '<label class="lp-location-check"><input type="checkbox" name="confirmed" required>'+
        '<span>このイベントと店舗・都道府県が一致することを確認しました</span></label>'+
      '<div class="lp-manual-export-buttons">'+
        '<button type="submit" class="primary">保存して全ユーザーに反映</button>'+
        '<button type="button" id="lpLocationClose">閉じる</button>'+
      '</div><p id="lpLocationEditorStatus" role="status" aria-live="polite" class="hint"></p>'+
      '</form>';
    document.body.append(dialog);
    const pageDialog=document.createElement('dialog');
    pageDialog.id='lpLocationPageDialog';
    pageDialog.setAttribute('aria-label','地域未確認イベントのページ状態を記録');
    pageDialog.innerHTML='<h3 tabindex="-1" id="lpLocationPageTitle">地域未確認：ページ状態を確認</h3>'+
      '<p id="lpLocationPageDescription" class="hint"></p>'+
      '<form id="lpLocationPageForm">'+
      '<label>LivePocket公式ページの確認結果<select name="reason" required>'+
      '<option value="" disabled selected>確認結果を選択してください</option>'+
      '<option value="not_found_404_410">404／410（ページが存在しない）</option>'+
      '<option value="official_removed_notice">公式に削除・非公開の案内あり</option>'+
      '<option value="clear">ページが復旧した（ページなしの記録を解除）</option>'+
      '</select></label>'+
      '<p class="hint">通信エラー・ログイン画面・アクセス制限だけの場合は削除済みと確定しないでください。'+
      'ページなしを保存しても抽選データは削除されず、全ユーザーに状態だけ反映します。</p>'+
      '<label class="lp-location-check"><input type="checkbox" name="confirmed" required>'+
      '<span>対象の公式URLを確認し、選択した結果であることを確認しました</span></label>'+
      '<div class="lp-manual-export-buttons">'+
      '<button type="submit" class="primary">ページ状態を保存して反映</button>'+
      '<button type="button" id="lpLocationPageClose">閉じる</button></div>'+
      '<p id="lpLocationPageEditorStatus" class="hint" role="status" aria-live="polite"></p>'+
      '</form>';
    document.body.append(pageDialog);
    $('lpLocationPageClose').addEventListener('click',()=>pageDialog.close());
    $('lpLocationPageForm').addEventListener('submit',lpLocationPageSubmit);
    $('lpLocationLoad').addEventListener('click',lpLocationLoad);
    $('lpLocationQuery').addEventListener('input',e=>{
      lpLocationSearch=e.target.value.trim().toLocaleLowerCase('ja-JP');
      lpLocationLimit=60;lpLocationRender();
    });
    $('lpLocationKind').addEventListener('change',e=>{
      lpLocationFilter=e.target.value;lpLocationLimit=60;lpLocationRender();
    });
    panel.addEventListener('click',async e=>{
      const edit=e.target.closest('button[data-lp-location-edit]');
      if(edit&&panel.contains(edit)){lpLocationOpen(edit.dataset.lpLocationEdit);return;}
      const page=e.target.closest('button[data-lp-location-page]');
      if(page&&panel.contains(page)){lpLocationPageOpen(page.dataset.lpLocationPage);return;}
      const more=e.target.closest('button[data-lp-location-more]');
      if(more&&panel.contains(more)){lpLocationLimit+=60;lpLocationRender();return;}
      const remove=e.target.closest('button[data-lp-location-remove]');
      if(remove&&panel.contains(remove)){
        const url=remove.dataset.lpLocationRemove;
        if(!isDeveloper()||!lpLocationOverrides.has(url))return;
        if(!window.confirm('このイベントの店舗・地域の手動修正を解除しますか？\n自動収集の値に戻ります。'))return;
        remove.disabled=true;
        try{
          await lpLocationRemove(url);
          $('lpLocationFeedback').textContent='✅ 店舗・地域の手動修正を解除しました。';
        }catch(error){
          $('lpLocationFeedback').textContent='⚠ 解除できません：'+(error?.message||error);
          remove.disabled=false;
        }
      }
    });
    $('lpLocationClose').addEventListener('click',()=>dialog.close());
    $('lpLocationForm').addEventListener('submit',lpLocationSubmit);
  }

  async function lpLocationLoad(){
    if(!isDeveloper()||lpLocationBusy)return;
    lpLocationBusy=true;
    const button=$('lpLocationLoad'),status=$('lpLocationStatus');
    button.disabled=true;button.textContent='読込中…';
    status.textContent='🔄 抽選情報と店舗・地域の修正記録を取得しています…';
    try{
      const [, , ,cardReady]=await Promise.all([
        loadLotteryEvents(true),lpLocationRefresh(true),lpCloudRefresh(true),lpCardRefresh(true)
      ]);
      if(!cardReady)throw Error('管理者の応募締切修正を確認できません：'+lpCardError);
      if(!lotteryBaseItems.length)throw Error('公開抽選一覧がまだ取得できていません');
      if(!lpLocationReady)throw Error(lpLocationError||'修正データの接続を確認できません');
      if(!lpCloudReady)throw Error(lpCloudError||'ページ状態の保存先に接続できません');
      lpLocationListLoaded=true;
      $('lpLocationFilters').hidden=false;
      lpLocationRender();
    }catch(error){
      status.textContent='⚠ 読み込みに失敗しました：'+(error?.message||error);
    }finally{
      lpLocationBusy=false;button.disabled=false;button.textContent='店舗・地域未確認を再読み込み';
    }
  }

  function lpLocationRender(){
    const panel=$('lpLocationPanel');
    if(!panel||!isDeveloper())return;
    const list=$('lpLocationList'),saved=$('lpLocationResolved');
    if(!lpLocationListLoaded){return;}
    if(!lpLocationReady){
      $('lpLocationStatus').textContent='⚠ 店舗・地域の修正サーバーに接続できません：'+lpLocationError;
      return;
    }
    const bases=lpLocationBaseList();
    const now=Date.now();
    const active=bases.filter(base=>!lpApplicationExpired(base.url,base.application_end_at,now));
    const incomplete=active.filter(base=>
      lpLocationNeedsManualReview(base)&&!lpLocationPageMissing(base));
    // A confirmed removed page resolves an unknown region; keep it accessible
    // in the folded handled list, including after the application deadline.
    const pageResolved=bases.filter(base=>
      !lotteryPrefectures(base).length&&lpLocationPageMissing(base));
    const cardStoresEdited=url=>{
      const edited=lpCardOverrides.get(url)?.edited_fields||[];
      return edited.includes('stores')||edited.includes('store_name')||
        edited.includes('prefecture');
    };
    const byUrl=new Map([...incomplete,...pageResolved,
      ...bases.filter(x=>lpLocationOverrides.has(x.url)||cardStoresEdited(x.url))]
      .map(x=>[x.url,x]));
    const all=[...byUrl.values()];
    const stored=all.filter(base=>lpLocationPageMissing(base)||
      (!lpLocationNeedsManualReview(base)&&
       (lpLocationOverrides.has(base.url)||cardStoresEdited(base.url))));
    const missing=all.filter(base=>lpLocationNeedsManualReview(base)&&
      !lpLocationPageMissing(base)&&
      !lpApplicationExpired(base.url,base.application_end_at,now));
    const search=base=>{
      if(!lpLocationSearch)return true;
      return [base.url,base.event_title,base.product_name,base.store_name,
        ...lotteryStoreEntries(base).map(s=>s.name)].filter(Boolean)
        .join(' ').toLocaleLowerCase('ja-JP').includes(lpLocationSearch);
    };
    const kind=base=>{
      const current=lpLocationEffective(base);
      return lpLocationFilter==='all'||
        (lpLocationFilter==='store'&&!lotteryStoreEntries(current).length)||
        (lpLocationFilter==='area'&&!lotteryPrefectures(current).length);
    };
    const visible=missing.filter(base=>search(base)&&kind(base));
    const unsafe=lotteryBaseItems.filter(item=>
      !lpApplicationExpired(item.url,item.application_end_at,now) &&
      Array.isArray(item.stores)&&item.stores.length>1 &&
      (!lotteryStoreEntries(item).length||!lotteryPrefectures(item).length)).length;
    $('lpLocationStatus').textContent='未対応 '+missing.length+'件 ／ 店舗名未確認 '+
      missing.filter(x=>!lotteryStoreEntries(lpLocationEffective(x)).length).length+
      '件 ／ 都道府県未確認 '+missing.filter(x=>!lotteryPrefectures(lpLocationEffective(x)).length).length+
      '件 ／ 対応済み '+stored.length+'件（ページなし '+stored.filter(lpLocationPageMissing).length+'件）'+
      (unsafe?' ／ 複数店舗・地域未確認（編集対象外） '+unsafe+'件':'');
    function card(base,done){
      const saved=lpLocationOverrides.get(base.url);
      const pageMissing=lpLocationPageMissing(base);
      const item=lotteryItems.find(x=>x.url===base.url)||base;
      const oldStores=lotteryStoreEntries(base);
      const oldAreas=lotteryPrefectures(base);
      const title=(item.event_title||item.product_name||'イベント名未確認').slice(0,150);
      const name=lotteryStoreEntries(item).map(x=>x.name).join('・')||'店舗未確認';
      const areas=lotteryPrefectures(item).join('・')||'都道府県未確認';
      return '<div class="lp-location-row"><div class="lp-location-row-body">'+
        '<strong>'+escape(title)+'</strong>'+
        '<p>店舗：'+escape(name)+' ／ 地域：'+escape(areas)+'</p>'+
        '<p class="lp-location-original">元データ：'+
          escape(oldStores.map(x=>x.name).join('・')||'店舗未確認')+' ／ '+
          escape(oldAreas.join('・')||'都道府県未確認')+'</p>'+
        (saved?'<p class="lp-location-stored">✅ 手動修正済み'+
          (saved.store_name?'・店舗':'')+(saved.prefecture?'・地域':'')+'</p>':'')+
        (pageMissing?'<p class="lp-location-stored">🚫 ページなし（保存済み）</p>':'')+
        '<a href="'+escape(base.url)+'" target="_blank" rel="noopener noreferrer">公式ページ ↗</a>'+
        '</div><div class="lp-location-actions">'+
          '<button type="button" data-lp-location-edit="'+escape(base.url)+'">'+
            (done?'再編集':'店舗・地域を編集')+'</button>'+
          (!oldAreas.length?'<button type="button" data-lp-location-page="'+escape(base.url)+'">'+
            (pageMissing?'ページ状態を再編集':'ページなしを記録')+'</button>':'')+
          (done&&saved?'<button type="button" data-lp-location-remove="'+
            escape(base.url)+'">修正を解除</button>':'')+
        '</div></div>';
    }
    list.innerHTML='<h4 class="lp-manual-list-title">⚠ 店舗・地域 未対応 '+visible.length+'件'+
      (lpLocationSearch||lpLocationFilter!=='all'?'（検索結果）':'')+'</h4>'+
      (visible.length?visible.slice(0,lpLocationLimit).map(x=>card(x,false)).join('')+
        (visible.length>lpLocationLimit?
          '<button type="button" id="lpLocationMore" data-lp-location-more>さらに表示（残り'+
          (visible.length-lpLocationLimit)+'件）</button>':'')
        :'<p class="hint">該当する未確認イベントはありません。</p>');
    const expanded=saved.querySelector('details.lp-location-saved-fold')?.open===true;
    const matching=stored.filter(search);
    saved.innerHTML='<details class="lp-location-saved-fold">'+
      '<summary>✅ 店舗・地域 対応済み・ページなし <span>'+stored.length+'件</span></summary>'+
      '<div class="lp-location-saved-content">'+
      '<p class="hint">保存済みとページなしの記録を表示します。ページ復旧の確認や再編集もここからできます。</p>'+
      (matching.length?matching.map(x=>card(x,true)).join(''):
        '<p class="hint">表示する保存済みデータはありません。</p>')+
      '</div></details>';
    if(expanded)saved.querySelector('details.lp-location-saved-fold').open=true;
  }

  function lpLocationOpen(url){
    if(!isDeveloper()||!lpLocationListLoaded||!lpLocationReady||!safeLotteryUrl(url))return;
    const base=lotteryBaseItems.find(x=>x.url===url);
    if(!base||(Array.isArray(base.stores)&&base.stores.length>1)){
      $('lpLocationFeedback').textContent='⚠ 複数店舗のイベントは一括修正できません。';return;
    }
    lpLocationEditing=url;
    const previous=lpLocationOverrides.get(url);
    const oldStores=lotteryStoreEntries(base);
    const oldAreas=lotteryPrefectures(base);
    $('lpLocationDescription').textContent='対象：'+url+
      ' ／ 元データの店舗：'+(oldStores.map(x=>x.name).join('・')||'未確認')+
      ' ／ 地域：'+(oldAreas.join('・')||'未確認')+
      '。確認できた項目だけ入力してください。';
    const form=$('lpLocationForm');
    form.reset();
    form.elements.namedItem('store_name').value=previous?.store_name||'';
    form.elements.namedItem('prefecture').value=previous?.prefecture||'';
    form.elements.namedItem('evidence').value=previous?.evidence||'';
    form.elements.namedItem('confirmed').checked=false;
    $('lpLocationEditorStatus').textContent='';
    $('lpLocationDialog').showModal();
    $('lpLocationDialogTitle').focus({preventScroll:true});
  }

  function lpLocationPageOpen(url){
    if(!isDeveloper()||!lpLocationListLoaded||!safeLotteryUrl(url))return;
    const base=lpLocationBaseList().find(item=>item.url===url);
    if(!base||lotteryPrefectures(base).length){
      $('lpLocationFeedback').textContent='⚠ この操作は地域未確認イベントのみ利用できます。';return;
    }
    if(!lpCloudReady){
      $('lpLocationFeedback').textContent='⚠ ページ状態の保存先に接続できません：'+
        (lpCloudError||'再読み込みしてください');return;
    }
    lpLocationPageEditing=url;
    const cloud=lpCloudOverrides.get(url);
    const form=$('lpLocationPageForm');
    form.reset();
    const existingReason=cloud?.resolution==='unavailable'?cloud.reason:
      (base.manual_page_unavailable?base.manual_page_unavailable_reason:'');
    if(Object.hasOwn(LP_MISSING_EVIDENCE,existingReason))
      form.elements.namedItem('reason').value=existingReason;
    $('lpLocationPageDescription').textContent='対象：'+url+
      ' ／ 元の地域は未確認。ページなしを登録すると地域未対応の一覧から外れます。'+
      (lpLocationPageMissing(base)?' 現在ページなしと記録されています。':'');
    $('lpLocationPageEditorStatus').textContent='';
    $('lpLocationPageDialog').showModal();
    $('lpLocationPageTitle').focus({preventScroll:true});
  }

  async function lpLocationPageSubmit(event){
    event.preventDefault();
    if(!isDeveloper()||lpLocationBusy||!lpCloudReady)return;
    const form=event.currentTarget,values=new FormData(form);
    const reason=String(values.get('reason')||'');
    const checked=values.get('confirmed')==='on';
    const message=$('lpLocationPageEditorStatus');
    if((!Object.hasOwn(LP_MISSING_EVIDENCE,reason)&&reason!=='clear')||!checked){
      message.textContent='⚠ 公式ページの確認結果と確認チェックを選択してください。';return;
    }
    const url=lpLocationPageEditing;
    const base=lpLocationBaseList().find(item=>item.url===url);
    if(!base||lotteryPrefectures(base).length){
      message.textContent='⚠ 対象が地域未確認イベントではありません。';return;
    }
    if(reason==='clear'&&!lpLocationPageMissing(base)){
      message.textContent='⚠ ページなしの記録がありません。';return;
    }
    const existing=lpCloudOverrides.get(url);
    if(existing?.resolution==='title' &&
       !window.confirm('既存のイベント名の手動修正をページ状態の記録に置き換えます。続けますか？'))return;
    lpLocationBusy=true;
    const button=form.querySelector('button[type=submit]');
    button.disabled=true;button.textContent='保存中…';
    message.textContent='🔄 ページ状態をSupabaseへ保存しています…';
    try{
      const unavailable=reason!=='clear';
      await lpCloudSave({event_url:url,resolution:unavailable?'unavailable':'active',
        event_title:null,reason:unavailable?reason:null,
        evidence:unavailable?LP_MISSING_EVIDENCE[reason]:'official_page_reopened'});
      $('lpLocationPageDialog').close();
      lpLocationRender();
      $('lpLocationFeedback').textContent=unavailable
        ? '✅ ページなしを保存しました。地域未対応から対応済みに移動しました。'
        : '✅ ページ復旧を保存しました。地域が未確認なら未対応に戻ります。';
    }catch(error){
      message.textContent='⚠ 保存できませんでした：'+(error?.message||error)+
        '。入力内容は保持しています。';
    }finally{
      lpLocationBusy=false;button.disabled=false;button.textContent='ページ状態を保存して反映';
    }
  }

  async function lpLocationSubmit(event){
    event.preventDefault();
    if(!isDeveloper()||!lpLocationReady||lpLocationBusy)return;
    const form=event.currentTarget,values=new FormData(form);
    const name=String(values.get('store_name')||'').trim().replace(/\s+/g,' ');
    const area=String(values.get('prefecture')||'');
    const evidence=String(values.get('evidence')||'');
    const checked=values.get('confirmed')==='on';
    const message=$('lpLocationEditorStatus');
    if((!name&&!area)||(name&&(name.length<2||name.length>160||
        /[\x00-\x1f\x7f]/.test(name))) ||
      (area&&!LP_MANUAL_AREAS.includes(area)) ||
      !['official_page_viewed','official_screenshot_viewed','official_store_notice_viewed'].includes(evidence) ||
      !checked){
      message.textContent='⚠ 店舗名・都道府県を1項目以上入力し、確認方法と確認チェックを選択してください。';
      return;
    }
    const base=lotteryBaseItems.find(x=>x.url===lpLocationEditing);
    if(!base||(Array.isArray(base.stores)&&base.stores.length>1)){
      message.textContent='⚠ このイベントは複数店舗のため、上書きできません。';return;
    }
    const originalName=lotteryStoreEntries(base).map(x=>x.name).join('・');
    const originalArea=lotteryPrefectures(base).join('・');
    if(((name&&originalName&&name!==originalName)||(area&&originalArea&&area!==originalArea)) &&
      !window.confirm('元の店舗名・都道府県と異なる値で上書きします。\n公式情報と一致することを確認しましたか？'))return;
    lpLocationBusy=true;
    const button=form.querySelector('button[type=submit]');
    button.disabled=true;button.textContent='保存中…';
    message.textContent='🔄 Supabaseへ保存しています…';
    try{
      const result=await lpLocationSave({event_url:lpLocationEditing,store_name:name||null,
        prefecture:area||null,evidence});
      $('lpLocationDialog').close();
      $('lpLocationFeedback').textContent='✅ 店舗・地域の修正を保存しました。全ユーザーの抽選一覧に反映されます。'+
        (result?.masterMessage||'');
    }catch(error){
      message.textContent='⚠ 保存できませんでした：'+(error?.message||error)+
        '。入力内容は保持しています。';
    }finally{
      lpLocationBusy=false;button.disabled=false;button.textContent='保存して全ユーザーに反映';
    }
  }

  function initLotteryDevRecheck() {
    const button = $('lpDevRecheckButton');
    const status = $('lpDevRecheckStatus');
    if (!button || !status) return;
    lpManualInitUI();
    lpMissingInitUI();
    lpLocationInitUI();
    $('lpDevResultsRefresh')?.addEventListener('click', () => loadLotteryDevResults({manual:true}));
    $('lpDevReviewFold')?.addEventListener('toggle',()=>{
      if($('lpDevReviewFold').open)lpDevReviewLoad();
    });
    $('lpDevReviewReload')?.addEventListener('click',lpDevReviewLoad);
    $('lpDevReviewSearch')?.addEventListener('input',lpDevReviewRender);
    $('lpDevReviewList')?.addEventListener('click',event=>{
      const button=event.target.closest('button[data-lp-dev-review-open]');
      if(button)lpDevReviewOpen(button.dataset.lpDevReviewOpen);
    });
    button.addEventListener('click', () => requestLotteryDevRecheck({automatic: false}));
  }


  // Developer-only sale preview. Access is enforced again by Supabase RLS.
  let developerSaleSnapshot = {events:[],items:[]};
  let developerSaleBusy = false;
  function renderDeveloperSalePreview(){
    if(!isDeveloper() || !$('guerrillaSalePanel')) return;
    const items = Array.isArray(developerSaleSnapshot.items) ? developerSaleSnapshot.items : [];
    const events = Array.isArray(developerSaleSnapshot.events) ? developerSaleSnapshot.events : [];
    const filter=$('guerrillaSaleShop');
    const value=filter.value;
    const shops=[...new Set(items.map(e=>String(e.shop||'')).filter(Boolean))].sort();
    filter.replaceChildren(new Option('全店舗','all'),...shops.map(shop=>new Option(shop,shop)));
    filter.value=shops.includes(value)?value:'all';
    const selected=x=>filter.value==='all'||x.shop===filter.value;
    $('guerrillaSaleCount').textContent=items.length+'件監視中 / 販売表示 '+items.filter(x=>x.status==='available').length+'件';
    function show(container,rows,message){
      container.replaceChildren();
      if(!rows.length){const p=document.createElement('p');p.className='hint';p.textContent=message;container.append(p);}
      rows.forEach(item=>{
        const el=document.createElement('article');el.className='guerrilla-sale-card';
        const head=document.createElement('strong');
        head.textContent=(item.shop||'店舗')+' / '+(item.product||'商品');
        const status=document.createElement('small');
        status.textContent=(item.detected_at?'販売開始を検知':item.status==='available'?'販売表示':item.status==='unavailable'?'在庫なし':item.status||'未確認')+' / '+(item.detected_at||item.checked_at||'未確認');
        el.append(head,status);
        try{const url=new URL(item.url);if(url.protocol==='https:'){
          const link=document.createElement('a');link.href=url.href;link.target='_blank';link.rel='noopener noreferrer';
          link.textContent='販売ページ ↗';el.append(link);
        }}catch(_){}
        container.append(el);
      });
    }
    show($('guerrillaSaleEvents'),events.filter(selected).slice(0,15),'販売開始の速報はまだありません。');
    show($('guerrillaSaleCurrent'),items.filter(selected),'監視対象はまだ登録されていません。');
    const badge=$('guerrillaSaleBadge');if(badge)badge.hidden=true;
  }
  async function refreshDeveloperSalePreview(){
    if(!isDeveloper()||!supabaseClient||developerSaleBusy)return;
    developerSaleBusy=true;
    const status=$('guerrillaSaleStatus');
    try{
      const {data,error}=await supabaseClient.from('guerrilla_sale_monitor_snapshot')
        .select('payload').eq('id','current').maybeSingle();
      if(error)throw error;
      developerSaleSnapshot=data?.payload||{events:[],items:[]};
      const {data:targets,error:targetError}=await supabaseClient.from('guerrilla_sale_monitor_targets')
        .select('id,shop,product,url,enabled').order('shop',{ascending:true});
      if(targetError)throw targetError;
      const activeItems=Array.isArray(developerSaleSnapshot.items)?developerSaleSnapshot.items:[];
      const statuses=new Map(activeItems.map(item=>[item.id,item]));
      developerSaleSnapshot.items=(targets||[]).map(target=>({
        ...target,...(statuses.get(target.id)||{}),
        status:target.enabled?(statuses.get(target.id)?.status||'unknown'):'設定待ち',
        reason:target.enabled?'':'商品ページと判定条件の設定待ち'
      }));
      renderDeveloperSalePreview();
      status.textContent='開発者専用プレビュー（認証済みの非公開データ）';
    }catch(error){status.textContent='監視結果の取得に失敗：'+error.message;}
    finally{developerSaleBusy=false;}
  }
  function initDeveloperSalePreview(){
    if(!$('guerrillaSalePanel'))return;
    $('guerrillaSaleRefresh').addEventListener('click',refreshDeveloperSalePreview);
    $('guerrillaSaleShop').addEventListener('change',renderDeveloperSalePreview);
    $('guerrillaSalePanel').addEventListener('toggle',()=>{
      if($('guerrillaSalePanel').open)refreshDeveloperSalePreview();
    });
  }

  // ========================================
  // 起動
  // ========================================

  function init() {
    try {
      console.log('Toreca Radar 地図自動調整版 起動開始');

      initAppTheme();
      initDeveloperSalePreview();
      loadReports();
      loadSavedStores();

      initProductDropdown();
      initMapProductFilter();
      initWishlist();
      initMapFilterDrawer();
      initChainDropdown();
      initCloudAdmin();
      initLotteryDevRecheck();
      initFriendPresence();
      initLottery();
      window.TorecaApplicationReturn?.init?.({
        getUserId:()=>authUser&&!discordRoleAuthPending?authUser.id:'',
        getContext:lotteryReturnContext,prepare:lotteryReturnPrepare,
        register:lotteryReturnRegister,
        openEditor:(url,owner)=>authUser?.id===owner?lotteryTrackerOpenEditor(url):undefined
      });
      lpResultsInit();
      bindEvents();
      initSearchInputs();
      // Hide lottery navigation before the asynchronous Discord login starts.
      updateLotteryVisibility();
      initDevAccordions();
      window.TorecaSupabaseUsage?.init?.({
        getClient:()=>supabaseClient,
        getUserId:()=>authUser&&!discordRoleAuthPending?authUser.id:'',
        isDev:isDeveloper
      });
      window.TorecaAdminLoginUsers?.init?.({
        getClient:()=>supabaseClient,
        getUserId:()=>authUser&&!discordRoleAuthPending?authUser.id:'',
        isDev:isDeveloper
      });
      window.TorecaStoreAliases?.init?.({
        getClient:()=>supabaseClient,
        getUserId:()=>authUser&&!discordRoleAuthPending?authUser.id:'',
        onChanged:()=>{
          // Recompute every visible store-based screen without changing originals.
          lpCloudApply();
          lpAppRender();
          renderLotteryTrackerSummary();
          window.TorecaSalesReference?.refresh?.(true);
          window.TorecaStoreMaps?.refresh?.(true);
          render();
          window.TorecaInfoPlaza?.onAliasesChanged?.();
        }
      });
      window.TorecaStoreUI?.init?.({getClient:()=>supabaseClient,isDev:isDeveloper,
        renderCards:renderLottery,escape,prefectures:LP_PREFECTURES,
        invalidateStoreChoices:async()=>{
          await lpSearchMasterLoading;
          lpSearchMasterStores=[];lpSearchMasterAt=0;
        }});
      window.TorecaStoreMaps?.init?.({
        getClient:()=>supabaseClient,
        getUserId:()=>authUser&&!discordRoleAuthPending?authUser.id:'',
        renderCards:renderLottery
      });
      window.TorecaInfoPlaza?.init?.({
        getClient:()=>supabaseClient,isDev:isDeveloper,
        getUserId:()=>authUser?.id||''
      });
      window.TorecaPokemonCards?.init?.({
        getClient:()=>supabaseClient,
        getUserId:()=>authUser&&!discordRoleAuthPending?authUser.id:'',
        navigate:switchTab,
        onCatalogLoaded:renderCloudAdminLists
      });
      window.TorecaSalesReference?.init?.({
        getClient:()=>supabaseClient,
        getUserId:()=>authUser&&!discordRoleAuthPending?authUser.id:'',
        renderCards:renderLottery,
        onDataChanged:()=>window.TorecaInfoPlaza?.onPublicDataChanged?.()
      });
      window.TorecaUnifiedReview?.init?.({
        isDeveloper,snapshot:lpDevUnifiedSnapshot,
        validUrl:safeLotteryUrl,isLivePocket:isLivePocketEventUrl,
        stores:lotteryStoreEntries,areas:lotteryPrefectures,
        validTitle:lpManualValidTitle,expired:lpApplicationExpired,escape,googleFormSourceHtml:lotteryGoogleFormSourceHtml,
        openEditor:lpDevUnifiedOpenEditor,fetchOne:lpDevFetchOne,
        openFetchedEditor:lpDevOpenFetchedEditor,
        getLivepocketFetches:lpDevLivepocketFetches,
        refreshSources:async()=>{
          await loadLotteryEvents(true);
          await Promise.all([lpCloudRefresh(true),lpLocationRefresh(true),
            lpExtRefresh(true),lpCardRefresh(true)]);
          await lpDevReviewLoad();
          lpCloudApply();
        }
      });

      get('foundAt').value = nowLocal();
      get('cancelEdit').hidden = true;
      updateCategoryHint();

      initMap();
      // v21.35: Only manual app refresh restores the tab saved in the URL.
      // A regular app launch still opens the map as before.
      let initialTab = 'map';
      try {
        const currentUrl = new URL(window.location.href);
        const requestedTab = currentUrl.searchParams.has('app_refresh')
          ? currentUrl.searchParams.get('app_tab') : null;
        const allowedTabs = ['map','add','history','lottery','appLottery','lotteryManage','lotteryResults','infoPlaza','pokemonCards','group','dev'];
        if(allowedTabs.includes(requestedTab))
          initialTab=deferProtectedTabUntilAuth(requestedTab);
        if (currentUrl.searchParams.has('app_tab')) {
          currentUrl.searchParams.delete('app_tab');
          window.history.replaceState(window.history.state, '', currentUrl.href);
        }
      } catch (error) {
        console.warn('更新時のタブ復元をスキップ:', error);
      }
      try {
        const linkedId=new URL(window.location.href).searchParams.get('app_lottery')||'';
        if(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(linkedId)){
          lpAppDeepLinkId=linkedId;
          initialTab=deferProtectedTabUntilAuth('lottery');
          $('lpSite').value='app';
          $('lpStatus').value='all';
          $('lpGenre').value='all';
          $('lpType').value='all';
          $('lpPrefecture').value='all';
          $('lpQuery').value='';
        }
      }catch(_) {}
      switchTab(initialTab);

      loadStoreCSV();
      loadProducts();
      initShared().catch(error => {
        console.error('共有機能初期化エラー',error);
        $('sharedStatus').textContent = '共有機能の初期化に失敗: ' + error.message;
      });

      console.log('Toreca Radar 7カテゴリ版 起動完了');
    } catch (error) {
      console.error('アプリ起動エラー:', error);
      alert(
        'アプリの起動中にエラーが発生しました。\n' +
        error.message
      );
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
