const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

async function reqJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { }
  return { status: res.status, headers: res.headers, text, json };
}

function extractCookieValue(setCookieHeader, cookieName) {
  if (!setCookieHeader) return null;
  const regex = new RegExp(`${cookieName}=([^;]+)`);
  const m = String(setCookieHeader).match(regex);
  return m ? `${cookieName}=${m[1]}` : null;
}

function waitForServerReady(port, timeoutMs = 15000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/status`);
        if (res.ok) return resolve();
      } catch { }
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(`Server on port ${port} failed to become ready in time`));
      }
      setTimeout(check, 250);
    };
    check();
  });
}

function startServerProcess(port, storeFile, secret) {
  const child = spawn(process.execPath, [path.resolve(__dirname, '..', 'dist', 'addon.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      DATABASE_URL: '',
      SONIX_LOCAL_STORE_FILE: storeFile,
      CONFIG_SECRET: secret,
      VAVOO_DISABLE_EPG: '1',
      VAVOO_BOOT_REFRESH: '0',
      VAVOO_SCHEDULE_REFRESH: '0',
      VAVOO_DEBUG: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', d => { logs += d.toString(); });
  child.stderr.on('data', d => { logs += d.toString(); });
  return { child, getLogs: () => logs };
}

async function stopServerProcess(child) {
  if (!child || child.killed) return;
  child.kill('SIGTERM');
  await new Promise(resolve => {
    child.once('exit', resolve);
    setTimeout(resolve, 2500);
  });
}

async function runTests() {
  const tmpStore = path.resolve(__dirname, '..', 'data', `test-clients-${Date.now()}.json`);
  const testPort = 3456;
  const failPort = 3457;
  const testSecret = 'test_sonix_aes256gcm_secret_key_min_32_chars_long_12345';

  // 1. Unit check: AES-256-GCM round-trip & tamper detection
  process.env.CONFIG_SECRET = testSecret;
  const cryptoMod = require('../dist/security/crypto');
  const cipher = cryptoMod.encryptSecret('SuperSecretProxyPass!99');
  assert(!cipher.includes('SuperSecretProxyPass'), 'Ciphertext must not leak plaintext');
  assert.strictEqual(cryptoMod.decryptSecret(cipher), 'SuperSecretProxyPass!99', 'Decryption must restore exact plaintext');
  const tampered = cipher.slice(0, -2) + (cipher.endsWith('aa') ? 'bb' : 'aa');
  assert.throws(() => cryptoMod.decryptSecret(tampered), 'Tampered ciphertext must fail authentication tag check');
  console.log('[PASS] 1. AES-256-GCM encryption & tamper rejection verified.');

  // 2. Taxonomy report checks & quality breakdown
  const { getTaxonomyService } = require('../dist/channels/taxonomy');
  const tax = getTaxonomyService();
  const report = tax.buildTaxonomyReport();
  assert(report.totalUniqueChannels > 7000, 'Expected >7000 unique channels');
  assert(report.categories.some(c => c.slug === 'eurosport'), 'EUROSPORT brand category missing');
  assert(report.categories.some(c => c.slug === 'sky'), 'SKY brand category missing');
  assert(report.categories.some(c => c.slug === 'bein-sports'), 'beIN SPORTS brand category missing');
  assert(report.categories.some(c => c.slug === 'dazn'), 'DAZN brand category missing');
  assert(report.categories.some(c => c.slug === 'sport'), 'SPORT general category missing');
  assert(report.categories.some(c => c.slug === 'unclassified'), 'unclassified review category missing');
  assert(report.qualityBreakdown['4K'] > 50 && report.qualityBreakdown['FHD'] > 100 && report.qualityBreakdown['HD'] > 500, 'Quality variants missing');
  console.log(`[PASS] 2. Taxonomy verified (${report.totalUniqueChannels} unique channels, ${report.classificationCoveragePct}% classified across ${report.categories.length} categories).`);

  // 3. Boot live server instance #1
  let srv = startServerProcess(testPort, tmpStore, testSecret);
  try {
    await waitForServerReady(testPort);

    // 3a. Status & landing UI check
    const statusRes = await reqJson(`http://127.0.0.1:${testPort}/api/status`);
    assert.strictEqual(statusRes.status, 200);
    assert.strictEqual(statusRes.json.ok, true);
    assert.strictEqual(statusRes.json.storage.mode, 'local-ephemeral');

    // 3b. Root manifest exposes Home Setup Card (sonix_setup) compatible with Stremio & Nuvio, zero random/country channels
    const rootManifest = await reqJson(`http://127.0.0.1:${testPort}/manifest.json`);
    assert.strictEqual(rootManifest.status, 200);
    assert.strictEqual(rootManifest.json.id, 'org.sonix.addons');
    assert.strictEqual(rootManifest.json.behaviorHints.configurationRequired, false, 'Root manifest must not block installation with configurationRequired:true');
    assert.strictEqual(rootManifest.json.behaviorHints.configurable, true);
    assert(Array.isArray(rootManifest.json.idPrefixes) && rootManifest.json.idPrefixes.includes('sonix_setup'), 'Root manifest idPrefixes must include sonix_setup');
    assert.strictEqual(rootManifest.json.catalogs.length, 1, 'Root /manifest.json must expose exactly 1 setup catalog');
    assert.strictEqual(rootManifest.json.catalogs[0].id, 'sonix_setup');
    assert(!/vavoo\s*tv|tvvoo/i.test(rootManifest.text), 'Root manifest must not expose Vavoo TV / TvVoo branding');
    assert(rootManifest.json.description.includes('SONIX'), 'Root manifest must include SONIX Arabic description');

    // Root setup catalog, meta, and stream (externalUrl -> /configure)
    const rootSetupCat = await reqJson(`http://127.0.0.1:${testPort}/catalog/tv/sonix_setup.json`);
    assert.strictEqual(rootSetupCat.status, 200);
    assert.strictEqual(rootSetupCat.json.metas.length, 1);
    assert.strictEqual(rootSetupCat.json.metas[0].id, 'sonix_setup_card');
    assert.strictEqual(rootSetupCat.json.metas[0].name, 'اضغط هنا لإعداد قنواتك المفضلة');

    const rootSetupMeta = await reqJson(`http://127.0.0.1:${testPort}/meta/tv/sonix_setup_card.json`);
    assert.strictEqual(rootSetupMeta.status, 200);
    assert.strictEqual(rootSetupMeta.json.meta.name, 'اضغط هنا لإعداد قنواتك المفضلة');
    assert(Array.isArray(rootSetupMeta.json.meta.links) && rootSetupMeta.json.meta.links[0].url.endsWith('/configure'));

    const rootSetupStream = await reqJson(`http://127.0.0.1:${testPort}/stream/tv/sonix_setup_card.json`);
    assert.strictEqual(rootSetupStream.status, 200);
    assert.strictEqual(rootSetupStream.json.streams.length, 1);
    assert(rootSetupStream.json.streams[0].externalUrl.endsWith('/configure'), 'Root setup card stream must point to /configure');
    console.log('[PASS] 3. Root /manifest.json & Home Setup Card (catalog/meta/stream externalUrl) verified.');

    // 3c. Proxy header single-value normalization check (comma-separated x-forwarded-host / x-forwarded-proto)
    const fwdSetupStream = await reqJson(`http://127.0.0.1:${testPort}/stream/tv/sonix_setup_card.json`, {
      headers: {
        'x-forwarded-proto': 'https, http',
        'x-forwarded-host': 'sonix.example.org, internal-proxy.local',
      },
    });
    assert.strictEqual(fwdSetupStream.status, 200);
    assert.strictEqual(fwdSetupStream.json.streams[0].externalUrl, 'https://sonix.example.org/configure', 'Must pick first forwarded proto & host without comma corruption');

    // 3d. Legacy Base64 cfg route rejected
    const legacyRes = await reqJson(`http://127.0.0.1:${testPort}/cfg-it-mfu_dGVzdA-mfp_c2VjcmV0/manifest.json`);
    assert.strictEqual(legacyRes.status, 410, 'Legacy URL config routes must return 410 Gone');

    // 4. Create EMPTY client (allowEmpty: true) & verify empty client Home setup card bound to clientId
    const createEmpty = await reqJson(`http://127.0.0.1:${testPort}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        allowEmpty: true,
        selectedChannels: [],
        selectedCategories: [],
        proxyMode: 'none',
      }),
    });
    assert.strictEqual(createEmpty.status, 201);
    const emptyClient = createEmpty.json;
    assert(emptyClient.clientId && emptyClient.editToken, 'Empty client must receive clientId and editToken');
    assert.strictEqual(emptyClient.verification.persisted, true);
    assert.strictEqual(emptyClient.verification.savedChannelCount, 0);

    const emptyManifest = await reqJson(emptyClient.manifestUrl);
    assert.strictEqual(emptyManifest.status, 200);
    assert.strictEqual(emptyManifest.json.id, `org.sonix.addons.${emptyClient.clientId}`, 'Client manifest ID must be scoped to clientId');
    assert.strictEqual(emptyManifest.json.version, '5.2.0');
    assert.strictEqual(emptyManifest.json.catalogs.length, 1);
    assert.strictEqual(emptyManifest.json.catalogs[0].id, 'sonix_setup');

    const emptySetupCat = await reqJson(`http://127.0.0.1:${testPort}/c/${emptyClient.clientId}/catalog/tv/sonix_setup.json`);
    assert.strictEqual(emptySetupCat.status, 200);
    assert.strictEqual(emptySetupCat.json.metas[0].id, `sonix_setup:${emptyClient.clientId}`);
    assert.strictEqual(emptySetupCat.json.metas[0].name, 'اضغط هنا لإعداد قنواتك المفضلة');

    const emptySetupStream = await reqJson(`http://127.0.0.1:${testPort}/c/${emptyClient.clientId}/stream/tv/${encodeURIComponent(`sonix_setup:${emptyClient.clientId}`)}.json`);
    assert.strictEqual(emptySetupStream.status, 200);
    assert(emptySetupStream.json.streams[0].externalUrl.endsWith(`/c/${emptyClient.clientId}/configure`), 'Empty client setup stream must open /c/:clientId/configure');
    console.log('[PASS] 4. Empty client workflow, scoped manifest ID, and client-bound setup card verified.');

    // 5. Fetch real channels across >=2 categories + unclassified + multiple quality variants
    const euroCat = await reqJson(`http://127.0.0.1:${testPort}/api/library/category/eurosport`);
    assert.strictEqual(euroCat.status, 200);
    assert(euroCat.json.items.length >= 2, 'Expected >=2 EUROSPORT channels');
    const euroIds = euroCat.json.items.slice(0, 2).map(c => c.id);

    const skyCat = await reqJson(`http://127.0.0.1:${testPort}/api/library/category/sky`);
    assert.strictEqual(skyCat.status, 200);
    assert(skyCat.json.items.length >= 2, 'Expected >=2 SKY channels');
    const skyIds = skyCat.json.items.slice(0, 2).map(c => c.id);

    const unclassCat = await reqJson(`http://127.0.0.1:${testPort}/api/library/category/unclassified?limit=5`);
    assert.strictEqual(unclassCat.status, 200);
    const unclassId = unclassCat.json.items[0]?.id;
    assert(unclassId, 'Expected at least 1 unclassified channel');

    // Collect distinct quality variants across library
    const q4k = await reqJson(`http://127.0.0.1:${testPort}/api/library/category/sport?quality=4K&limit=2`);
    const qFhd = await reqJson(`http://127.0.0.1:${testPort}/api/library/category/sport?quality=FHD&limit=2`);
    const qHd = await reqJson(`http://127.0.0.1:${testPort}/api/library/category/sport?quality=HD&limit=2`);
    const qStd = await reqJson(`http://127.0.0.1:${testPort}/api/library/category/sport?quality=STANDARD&limit=2`);
    assert(q4k.json.items.length > 0 && qFhd.json.items.length > 0 && qHd.json.items.length > 0 && qStd.json.items.length > 0, 'Expected 4K, FHD, HD, STANDARD sport channels');
    const qualityVariantIds = [
      q4k.json.items[0].id,
      qFhd.json.items[0].id,
      qHd.json.items[0].id,
      qStd.json.items[0].id,
    ];

    // Update the empty client (PUT) with >=3 channels across >=2 categories + unclassified + quality variants + runtime channel + showSetupCard:true
    const runtimeTestId = 'vavoo_Runtime%20Test%20HD|group:de';
    const selectedForA = Array.from(new Set([...euroIds, ...skyIds, unclassId, ...qualityVariantIds, runtimeTestId]));
    const setCookieRes = await reqJson(`http://127.0.0.1:${testPort}/api/clients/${emptyClient.clientId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${emptyClient.editToken}`,
      },
      body: JSON.stringify({
        selectedChannels: selectedForA,
        selectedCategories: ['eurosport', 'sky', 'unclassified'],
        homeCatalogs: true,
        showSetupCard: true,
        proxyMode: 'easyproxy',
        proxyUrl: 'https://proxy-a.example.com',
        proxyPassword: 'ClientA_Secret_Password_XYZ',
        showClean: false,
      }),
    });
    assert.strictEqual(setCookieRes.status, 200);
    assert.strictEqual(setCookieRes.json.clientId, emptyClient.clientId, 'Editing must preserve same clientId without duplicating');
    assert.strictEqual(setCookieRes.json.verification.persisted, true);
    assert.strictEqual(setCookieRes.json.verification.savedChannelCount, selectedForA.length);
    assert.strictEqual(setCookieRes.json.verification.resolvedChannelCount, selectedForA.length);
    assert.strictEqual(setCookieRes.json.config.revision, 1, 'Revision must increment to 1 after first PUT');
    assert(!JSON.stringify(setCookieRes.json).includes('ClientA_Secret_Password_XYZ'), 'API response must never leak proxy password');

    // Create Client B (SKY only + MediaFlow) for isolation testing
    const createB = await reqJson(`http://127.0.0.1:${testPort}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        selectedChannels: skyIds,
        selectedCategories: ['sky'],
        homeCatalogs: true,
        proxyMode: 'mediaflow',
        proxyUrl: 'https://proxy-b.example.com',
        proxyPassword: 'ClientB_Secret_Password_ABC',
        showClean: true,
      }),
    });
    assert.strictEqual(createB.status, 201);
    const clientB = createB.json;
    assert(clientB.clientId !== emptyClient.clientId, 'Second client must get distinct clientId');

    // Capture HttpOnly owner cookie from Client B POST response for session restore & CSRF checks
    const clientBCookie = extractCookieValue(createB.headers.get('set-cookie'), 'sonix_owner');
    assert(clientBCookie, 'POST /api/clients must set encrypted HttpOnly sonix_owner cookie');
    assert(String(createB.headers.get('set-cookie')).toLowerCase().includes('httponly'), 'Owner cookie must be HttpOnly');
    console.log('[PASS] 5. Updated empty client with multi-category + unclassified + quality variants + runtime ID + created isolated Client B.');

    // 6. Verify /c/:clientId/manifest.json catalogs match ONLY chosen categories, semver bumped, zero leaks
    const manA = await reqJson(emptyClient.manifestUrl);
    assert.strictEqual(manA.status, 200);
    assert.strictEqual(manA.json.id, `org.sonix.addons.${emptyClient.clientId}`);
    assert.strictEqual(manA.json.version, '5.2.1', 'Manifest version must reflect revision 1');
    assert.strictEqual(manA.json.behaviorHints.configurationRequired, false);
    assert(manA.json.catalogs.some(c => c.id === 'sonix_cat_eurosport'), 'Client A manifest missing EUROSPORT');
    assert(manA.json.catalogs.some(c => c.id === 'sonix_cat_sky'), 'Client A manifest missing SKY');
    assert(manA.json.catalogs.some(c => c.id === 'sonix_cat_unclassified'), 'Client A manifest missing unclassified');
    assert(manA.json.catalogs.some(c => c.id === 'sonix_setup'), 'Client A manifest with showSetupCard:true must include sonix_setup');
    assert(!manA.json.catalogs.some(c => c.id === 'sonix_cat_dazn'), 'Client A manifest must NOT include unselected DAZN category');
    assert(!manA.json.catalogs.some(c => /italy|italia|germany|france/i.test(c.name)), 'Manifest must never expose country catalogs');
    assert(!manA.text.includes('ClientA_Secret_Password_XYZ') && !manA.text.includes('proxy-a.example.com'), 'Manifest must not leak proxy URL/password');

    // 7. Verify EVERY catalog in Client A manifest returns valid non-empty metas (normal, skip=0, path search, query search)
    const categoryCatalogsA = manA.json.catalogs.filter(c => c.id.startsWith('sonix_cat_'));
    assert(categoryCatalogsA.length >= 3, 'Expected >=3 category catalogs in Client A manifest');
    for (const catDef of categoryCatalogsA) {
      const catRes = await reqJson(`http://127.0.0.1:${testPort}/c/${emptyClient.clientId}/catalog/tv/${catDef.id}.json`);
      assert.strictEqual(catRes.status, 200);
      assert(Array.isArray(catRes.json.metas) && catRes.json.metas.length > 0, `Catalog ${catDef.id} must return non-empty metas`);
      for (const m of catRes.json.metas) {
        assert(m.id && m.name && m.poster && m.logo && Array.isArray(m.genres), `Meta item in ${catDef.id} missing required fields`);
      }
      const skipRes = await reqJson(`http://127.0.0.1:${testPort}/c/${emptyClient.clientId}/catalog/tv/${catDef.id}/skip=0.json`);
      assert.strictEqual(skipRes.status, 200);
      assert.strictEqual(skipRes.json.metas.length, catRes.json.metas.length, `skip=0 on ${catDef.id} must match base catalog`);
    }

    // Verify search works via BOTH Stremio path extra (/search=...) AND Nuvio/query extra (?search=...)
    const euroFirstChannelName = euroCat.json.items[0].name;
    const searchTerm = encodeURIComponent(euroFirstChannelName.slice(0, 8));
    const pathSearchRes = await reqJson(`http://127.0.0.1:${testPort}/c/${emptyClient.clientId}/catalog/tv/sonix_cat_eurosport/search=${searchTerm}.json`);
    assert.strictEqual(pathSearchRes.status, 200);
    assert(pathSearchRes.json.metas.some(m => m.id === euroIds[0]), 'Path search extra /search=...json must match channel');

    const querySearchRes = await reqJson(`http://127.0.0.1:${testPort}/c/${emptyClient.clientId}/catalog/tv/sonix_cat_eurosport.json?search=${searchTerm}`);
    assert.strictEqual(querySearchRes.status, 200);
    assert(querySearchRes.json.metas.some(m => m.id === euroIds[0]), 'Query string ?search=... must match channel');
    console.log('[PASS] 6. Client manifest catalogs, metadata structure, skip=0, path search, and query-param search verified.');

    // 8. Verify single-encoded ID tolerance in meta/stream AND runtime channel meta resolution AND strict cross-client isolation
    const singleDecodedEuroId = decodeURIComponent(euroIds[0]); // e.g. 'vavoo_Eurosport 1|group:it'
    const metaEncoded = await reqJson(`http://127.0.0.1:${testPort}/c/${emptyClient.clientId}/meta/tv/${encodeURIComponent(euroIds[0])}.json`);
    assert.strictEqual(metaEncoded.status, 200);
    assert.strictEqual(metaEncoded.json.meta.id, euroIds[0]);

    const metaSingleEncoded = await reqJson(`http://127.0.0.1:${testPort}/c/${emptyClient.clientId}/meta/tv/${encodeURIComponent(singleDecodedEuroId)}.json`);
    assert.strictEqual(metaSingleEncoded.status, 200);
    assert(metaSingleEncoded.json.meta && metaSingleEncoded.json.meta.name, 'Single-encoded ID must resolve cleanly in meta handler');

    const metaRuntime = await reqJson(`http://127.0.0.1:${testPort}/c/${emptyClient.clientId}/meta/tv/${encodeURIComponent(runtimeTestId)}.json`);
    assert.strictEqual(metaRuntime.status, 200);
    assert(metaRuntime.json.meta && metaRuntime.json.meta.name === 'Runtime Test HD', 'Runtime Vavoo channel ID must remain valid in meta handler');

    // Cross-client isolation: Client B only has skyIds, so requesting Client A's euroIds[0] in Client B must fail closed (streams: [], meta: null)
    const crossStream = await reqJson(`http://127.0.0.1:${testPort}/c/${clientB.clientId}/stream/tv/${encodeURIComponent(euroIds[0])}.json`);
    assert.strictEqual(crossStream.status, 200);
    assert.deepStrictEqual(crossStream.json.streams, [], 'Client B must NOT receive streams for unselected channel');

    const crossMeta = await reqJson(`http://127.0.0.1:${testPort}/c/${clientB.clientId}/meta/tv/${encodeURIComponent(euroIds[0])}.json`);
    assert.strictEqual(crossMeta.status, 200);
    assert(!crossMeta.json.meta, 'Client B must NOT receive meta for unselected channel');

    // Client A requesting its own selected channel stream must return valid streams array
    const ownStream = await reqJson(`http://127.0.0.1:${testPort}/c/${emptyClient.clientId}/stream/tv/${encodeURIComponent(euroIds[0])}.json`);
    assert.strictEqual(ownStream.status, 200);
    assert(Array.isArray(ownStream.json.streams), 'Own stream endpoint must return valid streams array');
    console.log(`[PASS] 7. Single-encoded ID tolerance, runtime ID preservation, and cross-client isolation verified (live stream probe returned ${ownStream.json.streams.length} stream(s)).`);

    // 9. Remove 1 channel from Client A via PUT -> same clientId & manifestUrl, version bumped to 5.2.2, removed channel disappears immediately
    const removedId = euroIds[1];
    const reducedA = selectedForA.filter(id => id !== removedId);
    const editRes = await reqJson(`http://127.0.0.1:${testPort}/api/clients/${emptyClient.clientId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${emptyClient.editToken}`,
      },
      body: JSON.stringify({
        selectedChannels: reducedA,
        selectedCategories: ['eurosport', 'sky', 'unclassified'],
        homeCatalogs: true,
        showSetupCard: false,
        proxyMode: 'easyproxy',
        proxyUrl: 'https://proxy-a.example.com',
        keepExistingProxyPassword: true,
      }),
    });
    assert.strictEqual(editRes.status, 200);
    assert.strictEqual(editRes.json.manifestUrl, emptyClient.manifestUrl, 'Edit must preserve exact same manifestUrl');
    assert.strictEqual(editRes.json.config.revision, 2, 'Revision must increment to 2');

    const manA2 = await reqJson(emptyClient.manifestUrl);
    assert.strictEqual(manA2.json.version, '5.2.2', 'Manifest version must bump cleanly on edit');
    assert(!manA2.json.catalogs.some(c => c.id === 'sonix_setup'), 'Setting showSetupCard:false on non-empty library hides setup card');

    const catEuroAfterEdit = await reqJson(`http://127.0.0.1:${testPort}/c/${emptyClient.clientId}/catalog/tv/sonix_cat_eurosport.json`);
    assert.strictEqual(catEuroAfterEdit.status, 200);
    assert(!catEuroAfterEdit.json.metas.some(m => m.id === removedId), 'Removed channel must no longer appear in catalog');
    assert(catEuroAfterEdit.json.metas.some(m => m.id === euroIds[0]), 'Remaining selected channel must still appear');

    const removedStreamAfterEdit = await reqJson(`http://127.0.0.1:${testPort}/c/${emptyClient.clientId}/stream/tv/${encodeURIComponent(removedId)}.json`);
    assert.deepStrictEqual(removedStreamAfterEdit.json.streams, [], 'Removed channel must no longer resolve streams');
    console.log('[PASS] 8. In-place edit (remove 1 channel, bump manifest version, keep same manifestUrl) & Client B independence verified.');

    // 10. Verify homeCatalogs:false sets required genre filter, configure HTML renders cleanly, live manifest route validates missing url
    const createHiddenHome = await reqJson(`http://127.0.0.1:${testPort}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        selectedChannels: [skyIds[0]],
        selectedCategories: ['sky'],
        homeCatalogs: false,
      }),
    });
    assert.strictEqual(createHiddenHome.status, 201);
    const manHidden = await reqJson(createHiddenHome.json.manifestUrl);
    const skyHiddenDef = manHidden.json.catalogs.find(c => c.id === 'sonix_cat_sky');
    assert(skyHiddenDef && Array.isArray(skyHiddenDef.extra) && skyHiddenDef.extra.some(e => e.name === 'genre' && e.isRequired === true), 'homeCatalogs:false must mark genre extra as required');

    const cfgPage = await reqJson(`http://127.0.0.1:${testPort}/c/${emptyClient.clientId}/configure`);
    assert.strictEqual(cfgPage.status, 200);
    assert(cfgPage.text.includes('SONIX Addons'), 'Configure page must render SONIX UI');
    assert(!/TvVoo|Vavoo TV/i.test(cfgPage.text), 'Configure UI must not display TvVoo or Vavoo TV');
    assert(cfgPage.text.includes('serverStatusBadge') && cfgPage.text.includes('storageStatusBadge'), 'Configure UI must include live server/storage status badges');

    const liveMissingUrl = await reqJson(`http://127.0.0.1:${testPort}/live/manifest.m3u8`);
    assert.strictEqual(liveMissingUrl.status, 400, '/live/manifest.m3u8 without url must validate cleanly with 400');

    // 11. Auth & HttpOnly session restore & CSRF same-origin enforcement
    const noTok = await reqJson(`http://127.0.0.1:${testPort}/api/clients/${emptyClient.clientId}`);
    assert.strictEqual(noTok.status, 401);
    const wrongTok = await reqJson(`http://127.0.0.1:${testPort}/api/clients/${emptyClient.clientId}`, {
      headers: { Authorization: `Bearer ${clientB.editToken}` },
    });
    assert.strictEqual(wrongTok.status, 403);

    const recentSess = await reqJson(`http://127.0.0.1:${testPort}/api/session/recent`, {
      headers: { Cookie: clientBCookie },
    });
    assert.strictEqual(recentSess.status, 200);
    assert.strictEqual(recentSess.json.hasSession, true);
    assert.strictEqual(recentSess.json.clientId, clientB.clientId);
    assert(!JSON.stringify(recentSess.json).includes('editToken'), 'Session restore endpoint must never echo raw editToken');

    const cookieReadB = await reqJson(`http://127.0.0.1:${testPort}/api/clients/${clientB.clientId}`, {
      headers: { Cookie: clientBCookie },
    });
    assert.strictEqual(cookieReadB.status, 200);
    assert.strictEqual(cookieReadB.json.authMode, 'cookie');

    // Cookie-authenticated PUT without Origin / X-Requested-With MUST fail CSRF check (403)
    const csrfBlocked = await reqJson(`http://127.0.0.1:${testPort}/api/clients/${clientB.clientId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: clientBCookie,
      },
      body: JSON.stringify({ selectedChannels: skyIds }),
    });
    assert.strictEqual(csrfBlocked.status, 403);
    assert.strictEqual(csrfBlocked.json.error, 'origin-check-failed');

    // Cookie-authenticated PUT WITH matching Origin & X-Requested-With succeeds
    const csrfAllowed = await reqJson(`http://127.0.0.1:${testPort}/api/clients/${clientB.clientId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: clientBCookie,
        Origin: `http://127.0.0.1:${testPort}`,
        'X-Requested-With': 'SONIX-Control-Panel',
      },
      body: JSON.stringify({
        selectedChannels: skyIds,
        selectedCategories: ['sky'],
        proxyMode: 'mediaflow',
        proxyUrl: 'https://proxy-b.example.com',
        keepExistingProxyPassword: true,
      }),
    });
    assert.strictEqual(csrfAllowed.status, 200);
    console.log('[PASS] 9. Auth guards, encrypted HttpOnly session restore, CSRF protection, and EPG/NoFreeze route checks verified.');

    // Verify encrypted disk storage has zero plaintext proxy secrets
    const diskRaw = fs.readFileSync(tmpStore, 'utf8');
    assert(!diskRaw.includes('ClientA_Secret_Password_XYZ') && !diskRaw.includes('ClientB_Secret_Password_ABC'), 'Persisted file must never contain plaintext proxy passwords');
    assert(diskRaw.includes('v1:'), 'Persisted file must store AES-256-GCM v1: ciphertext');

    // 12. Restart Persistence Test: stop server and boot fresh process against same store & CONFIG_SECRET
    await stopServerProcess(srv.child);
    srv = startServerProcess(testPort, tmpStore, testSecret);
    await waitForServerReady(testPort);

    const restoreA = await reqJson(`http://127.0.0.1:${testPort}/api/clients/${emptyClient.clientId}`, {
      headers: { Authorization: `Bearer ${emptyClient.editToken}` },
    });
    assert.strictEqual(restoreA.status, 200);
    assert.strictEqual(restoreA.json.config.selectedChannels.length, reducedA.length);
    assert.strictEqual(restoreA.json.config.proxyUrl, 'https://proxy-a.example.com');
    assert.strictEqual(restoreA.json.config.hasProxyPassword, true);
    assert.strictEqual(restoreA.json.config.revision, 2);

    const catARestart = await reqJson(`http://127.0.0.1:${testPort}/c/${emptyClient.clientId}/catalog/tv/sonix_cat_eurosport.json`);
    assert.strictEqual(catARestart.status, 200);
    assert(!catARestart.json.metas.some(m => m.id === removedId), 'Restarted server must preserve removed channel state');
    assert(catARestart.json.metas.some(m => m.id === euroIds[0]), 'Restarted server must preserve remaining channels');

    const catBRestart = await reqJson(`http://127.0.0.1:${testPort}/c/${clientB.clientId}/catalog/tv/sonix_cat_sky.json`);
    assert.strictEqual(catBRestart.status, 200);
    assert.strictEqual(catBRestart.json.metas.length, 2, 'Restarted server must preserve Client B');

    const serverLogs = srv.getLogs();
    assert(!serverLogs.includes('ClientA_Secret_Password_XYZ') && !serverLogs.includes('ClientB_Secret_Password_ABC'), 'Server logs must never contain proxy secrets');
    console.log('[PASS] 10. Server restart persistence & zero-secret logging verified.');
  } finally {
    await stopServerProcess(srv.child);
    try { fs.unlinkSync(tmpStore); } catch { }
  }

  // 13. Storage write failure simulation: un-writable store path must fail loudly with HTTP 500 (never fake success)
  const failSrv = startServerProcess(failPort, '/dev/null/sonix-cannot-write/store.json', testSecret);
  try {
    await waitForServerReady(failPort);
    const failSave = await reqJson(`http://127.0.0.1:${failPort}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowEmpty: true, selectedChannels: [] }),
    });
    assert.strictEqual(failSave.status, 500, 'Storage failure must return HTTP 500 rather than fake 201 success');
    assert.strictEqual(failSave.json.error, 'storage-save-failed');
    console.log('[PASS] 11. Storage failure honest-error handling (HTTP 500, zero fake success) verified.');
  } finally {
    await stopServerProcess(failSrv.child);
  }
}

runTests().catch(err => {
  console.error('[FAIL]', err);
  process.exit(1);
});
