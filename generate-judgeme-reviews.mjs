#!/usr/bin/env node
/**
 * ============================================================================
 * GÉNÉRATEUR DE JSON D'AVIS JUDGE.ME — v2 MULTILINGUE (mode liste, léger & robuste)
 * ----------------------------------------------------------------------------
 * 1. Récupère les avis d'une SÉLECTION de produits (liste de handles), filtre
 *    les notes >= MIN_RATING, trie par date, garde les LIMIT plus récents.
 *    → écrit judgeme-reviews.json (français, comme avant)
 *
 * 2. NOUVEAU : traduit titre + corps + nom produit de chaque avis via DeepL
 *    en DE / EN / ES / IT / NL.
 *    → écrit judgeme-reviews.de.json, .en.json, .es.json, .it.json, .nl.json
 *
 *    Un CACHE (translations-cache.json, committé dans le repo) garantit qu'un
 *    avis déjà traduit n'est JAMAIS retraduit → consommation DeepL quasi nulle
 *    en régime de croisière (~20 nouveaux avis/mois max × 5 langues).
 *
 * Les tokens RESTENT dans les secrets GitHub (jamais ici) :
 *   - JUDGEME_API_TOKEN : Private token Judge.me
 *   - DEEPL_API_KEY     : clé API DeepL (plan Free = 500 000 caractères/mois)
 *
 * PRÉREQUIS : Node.js 18+.
 * UTILISATION LOCALE :
 *   SHOP_DOMAIN="le-petit-lunetier.myshopify.com" \
 *   JUDGEME_API_TOKEN="ton_private_token" \
 *   DEEPL_API_KEY="ta_cle_deepl" \
 *   node generate-judgeme-reviews.mjs
 *
 * Sans DEEPL_API_KEY : le script génère seulement le JSON français (comme avant)
 * et laisse les fichiers traduits existants intacts.
 * ============================================================================
 */

import { writeFileSync, readFileSync, existsSync } from 'node:fs';

// ─────────────────────────────────────────────────────────────────────────────
// ⚙️  CONFIGURATION — À ADAPTER
// ─────────────────────────────────────────────────────────────────────────────

// MODE DE COLLECTE :
//  - Liste VIDE []  → mode "TOUT LE MAGASIN" : balaie les RECENT_PAGES × 100 avis
//    publiés les plus récents, tous produits confondus (recommandé).
//  - Liste remplie  → mode "liste" : uniquement les avis de ces handles
//    (ex: 'annie-j-ecaille-lumiere-bleue').
const PRODUCT_HANDLES = [];

// Nombre de pages de 100 avis balayées en mode "tout le magasin" (600 = large).
const RECENT_PAGES = 6;

const MIN_RATING          = 3;     // notes minimales conservées (3 -> 3, 4 et 5★)
const LIMIT               = 20;    // nombre d'avis final
const REQUIRE_TEXT        = false; // true = uniquement les avis avec un vrai commentaire
const INCLUDE_UNPUBLISHED = false; // ⚠️ true = inclut les avis NON publiés
const PAGES_PER_PRODUCT   = 2;     // pages de 100 avis par produit
const REQUEST_DELAY_MS    = 300;   // pause entre requêtes (anti rate-limit)

// ── ROTATION : le carrousel change même sans nouvel avis ──
// Les ALWAYS_NEWEST avis les plus récents sont TOUJOURS affichés en tête.
// Le reste (LIMIT - ALWAYS_NEWEST) est tiré au sort dans tout le pool d'avis
// récupérés, avec un tirage déterministe qui change tous les ROTATION_DAYS jours.
// Les avis AVEC commentaire sont prioritaires dans le tirage.
const ALWAYS_NEWEST  = 6;
const ROTATION_DAYS  = 2;

// Langues cibles : clé = suffixe de fichier, valeur = code DeepL
const TARGET_LANGS = {
  de: 'DE',
  en: 'EN-GB',
  es: 'ES',
  it: 'IT',
  nl: 'NL',
  pt: 'PT-PT', // portugais europeen (marche /pt-eu)
};

const OUTPUT_FILE = 'judgeme-reviews.json';
const CACHE_FILE  = 'translations-cache.json';
const BASE        = 'https://api.judge.me/api/v1';

// ─────────────────────────────────────────────────────────────────────────────
// 🔒  IDENTIFIANTS (variables d'environnement)
// ─────────────────────────────────────────────────────────────────────────────
const SHOP_DOMAIN   = process.env.SHOP_DOMAIN;
const API_TOKEN     = process.env.JUDGEME_API_TOKEN;
const DEEPL_API_KEY = process.env.DEEPL_API_KEY || '';
const AUTH = `shop_domain=${encodeURIComponent(SHOP_DOMAIN || '')}&api_token=${encodeURIComponent(API_TOKEN || '')}`;

// Clés Free DeepL se terminent par ":fx" → endpoint api-free
const DEEPL_ENDPOINT = DEEPL_API_KEY.endsWith(':fx')
  ? 'https://api-free.deepl.com/v2/translate'
  : 'https://api.deepl.com/v2/translate';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function assertEnv() {
  const missing = [];
  if (!SHOP_DOMAIN) missing.push('SHOP_DOMAIN');
  if (!API_TOKEN) missing.push('JUDGEME_API_TOKEN');
  if (missing.length) {
    console.error(`\n❌ Variable(s) d'environnement manquante(s) : ${missing.join(', ')}\n`);
    process.exit(1);
  }
}

// fetch JSON avec 1 retry en cas de rate limit (429) ou erreur serveur (5xx)
async function getJson(url, attempt = 0) {
  const res = await fetch(url);
  if ((res.status === 429 || res.status >= 500) && attempt < 1) {
    await sleep(2000);
    return getJson(url, attempt + 1);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} sur ${url.replace(API_TOKEN, '***')}`);
  return res.json();
}

// Handle Shopify -> ID interne Judge.me (+ titre)
async function resolveInternalId(handle) {
  const url = `${BASE}/products/-1?${AUTH}&handle=${encodeURIComponent(handle)}`;
  const data = await getJson(url);
  const product = data.product || data;
  if (!product || !product.id) throw new Error(`Produit introuvable pour le handle "${handle}"`);
  return { id: product.id, title: product.title || handle, handle };
}

// Avis d'un produit (quelques pages max)
async function fetchReviews(productInternalId) {
  const publishedParam = INCLUDE_UNPUBLISHED ? '' : '&published=true';
  let all = [];
  for (let page = 1; page <= PAGES_PER_PRODUCT; page++) {
    const url = `${BASE}/reviews?${AUTH}&product_id=${productInternalId}&per_page=100${publishedParam}&page=${page}`;
    const data = await getJson(url);
    const reviews = Array.isArray(data.reviews) ? data.reviews : [];
    all = all.concat(reviews);
    if (reviews.length < 100) break;
    await sleep(REQUEST_DELAY_MS);
  }
  return all;
}

// TOUS les avis publiés du magasin, du plus récent au plus ancien (RECENT_PAGES pages max).
// L'API renvoie normalement les avis les plus récents en premier ; si l'ordre inverse est
// détecté, on bascule automatiquement sur les DERNIÈRES pages.
async function fetchStoreReviews() {
  const publishedParam = INCLUDE_UNPUBLISHED ? '' : '&published=true';
  let all = [];
  for (let page = 1; page <= RECENT_PAGES; page++) {
    const url = `${BASE}/reviews?${AUTH}&per_page=100${publishedParam}&page=${page}`;
    const data = await getJson(url);
    const reviews = Array.isArray(data.reviews) ? data.reviews : [];

    // Détection de l'ordre sur la 1re page
    if (page === 1 && reviews.length > 1) {
      const firstDate = new Date(reviews[0].created_at || 0);
      const lastDate = new Date(reviews[reviews.length - 1].created_at || 0);
      if (firstDate < lastDate) {
        console.log('  ℹ️ Ordre croissant détecté — lecture des dernières pages (les plus récentes)');
        const countData = await getJson(`${BASE}/reviews/count?${AUTH}${publishedParam}`);
        const totalPages = Math.max(1, Math.ceil((countData.count || 0) / 100));
        all = [];
        for (let p = totalPages; p >= Math.max(1, totalPages - RECENT_PAGES + 1); p--) {
          const d2 = await getJson(`${BASE}/reviews?${AUTH}&per_page=100${publishedParam}&page=${p}`);
          all = all.concat(Array.isArray(d2.reviews) ? d2.reviews : []);
          await sleep(REQUEST_DELAY_MS);
        }
        return all;
      }
    }

    all = all.concat(reviews);
    if (reviews.length < 100) break;
    await sleep(REQUEST_DELAY_MS);
  }
  return all;
}

function reviewerName(r) {
  return (r.reviewer && (r.reviewer.name || r.reviewer.email)) || r.reviewer_name || 'Client vérifié';
}
function isVerified(r) {
  return r.verified === 'buyer' || r.verified === true || r.verified === 'verified';
}

function cleanReview(raw, product) {
  const isShopReview = (product.handle || '').trim() === 'judgeme-shop-reviews'; const title = isShopReview ? '' : (product.title || '').trim();
  const handle = isShopReview ? '' : (product.handle || '').trim();
  let body = (raw.body || '').trim();
  if (title && body === title) body = ''; // neutralise les "note seule"
  return {
    id: raw.id,
    rating: Number(raw.rating) || 0,
    title: (raw.title || '').trim(),
    body,
    reviewer: String(reviewerName(raw)).trim(),
    verified: Boolean(isVerified(raw)),
    date: raw.created_at || raw.updated_at || null,
    // Avis boutique (sans produit) : champs à null, la section n'affiche pas le lien
    product_title: title || null,
    product_handle: handle || null,
    product_url: handle ? `/products/${handle}` : null,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 🌍  TRADUCTION (DeepL + cache)
// ─────────────────────────────────────────────────────────────────────────────

// Empreinte simple du contenu source : si l'avis change, on retraduit.
function srcHash(review) {
  const s = `${review.title} ${review.body} ${review.product_title}`;
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

function loadCache() {
  if (!existsSync(CACHE_FILE)) return {};
  try { return JSON.parse(readFileSync(CACHE_FILE, 'utf8')); }
  catch { console.warn('⚠️ Cache de traductions illisible — repart de zéro.'); return {}; }
}

// Appel DeepL par lots (max 40 textes / requête), avec 1 retry
async function deeplTranslate(texts, targetLang, attempt = 0) {
  const res = await fetch(DEEPL_ENDPOINT, {
    method: 'POST',
    headers: {
      'Authorization': `DeepL-Auth-Key ${DEEPL_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ text: texts, target_lang: targetLang }),
  });
  if ((res.status === 429 || res.status >= 500) && attempt < 2) {
    await sleep(3000);
    return deeplTranslate(texts, targetLang, attempt + 1);
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`DeepL HTTP ${res.status} (${targetLang}) ${detail.slice(0, 200)}`);
  }
  const data = await res.json();
  return data.translations.map(t => t.text);
}

/**
 * Traduit les avis vers une langue, en s'appuyant sur le cache.
 * Retourne { reviews: [...avis traduits], cacheUpdated: bool }
 */
async function translateReviews(reviews, langKey, deeplCode, cache) {
  const pending = [];   // { review, fields: ['title','body','product_title'] }
  let cacheUpdated = false;

  // 1. Repérer ce qui manque au cache
  for (const r of reviews) {
    const key = `${r.id}:${langKey}`;
    const h = srcHash(r);
    const hit = cache[key];
    if (!hit || hit.h !== h) pending.push({ review: r, hash: h });
  }

  // 2. Traduire les manquants par lots
  if (pending.length) {
    console.log(`  → ${langKey.toUpperCase()} : ${pending.length} avis à traduire (${reviews.length - pending.length} en cache)`);
    // Chaque avis = 3 champs (les vides sont envoyés tels quels : DeepL les renvoie vides,
    // ça simplifie l'alignement et coûte 0 caractère)
    const texts = [];
    for (const p of pending) texts.push(p.review.title || '', p.review.body || '', p.review.product_title || '');

    const translated = [];
    for (let i = 0; i < texts.length; i += 39) { // 39 = multiple de 3, < 50 (limite DeepL)
      const chunk = texts.slice(i, i + 39);
      translated.push(...await deeplTranslate(chunk, deeplCode));
      await sleep(500);
    }

    pending.forEach((p, idx) => {
      cache[`${p.review.id}:${langKey}`] = {
        h: p.hash,
        title: translated[idx * 3] || '',
        body: translated[idx * 3 + 1] || '',
        product_title: translated[idx * 3 + 2] || p.review.product_title,
      };
    });
    cacheUpdated = true;
  } else {
    console.log(`  → ${langKey.toUpperCase()} : 100 % en cache, aucun appel DeepL`);
  }

  // 3. Construire les avis traduits depuis le cache
  const out = reviews.map(r => {
    const t = cache[`${r.id}:${langKey}`] || {};
    return {
      ...r,
      title: t.title !== undefined ? t.title : r.title,
      body: t.body !== undefined ? t.body : r.body,
      product_title: t.product_title || r.product_title,
    };
  });

  return { reviews: out, cacheUpdated };
}

// ─────────────────────────────────────────────────────────────────────────────
// 🎲  ROTATION DÉTERMINISTE (change tous les ROTATION_DAYS jours)
// ─────────────────────────────────────────────────────────────────────────────

// PRNG déterministe (mulberry32) : même seed → même tirage
function mulberry32(a) {
  return function() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle(arr, seed) {
  const rnd = mulberry32(seed);
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Sélectionne les avis affichés :
 *  - les ALWAYS_NEWEST plus récents, toujours
 *  - puis un tirage rotatif dans le reste du pool (avis avec texte prioritaires)
 */
function selectWithRotation(pool) {
  const newest = pool.slice(0, ALWAYS_NEWEST);
  const rest = pool.slice(ALWAYS_NEWEST);
  const withText = rest.filter(r => r.body && r.body.length > 0);
  const noText   = rest.filter(r => !r.body || r.body.length === 0);

  const seed = Math.floor(Date.now() / (ROTATION_DAYS * 86400000));
  const picked = seededShuffle(withText, seed)
    .concat(seededShuffle(noText, seed + 1))
    .slice(0, Math.max(0, LIMIT - newest.length));

  console.log(`\n🎲 Rotation : ${newest.length} plus récents + ${picked.length} tirés du pool (${rest.length} disponibles, seed ${seed})`);
  return newest.concat(picked);
}

// Purge le cache des avis qui ne sont plus dans le pool (évite qu'il grossisse sans fin)
function pruneCache(cache, reviews) {
  const validIds = new Set(reviews.map(r => String(r.id)));
  let pruned = 0;
  for (const key of Object.keys(cache)) {
    const id = key.split(':')[0];
    if (!validIds.has(id)) { delete cache[key]; pruned++; }
  }
  if (pruned) console.log(`  → cache purgé de ${pruned} entrée(s) obsolète(s)`);
}

// ─────────────────────────────────────────────────────────────────────────────
// 🚀  MAIN
// ─────────────────────────────────────────────────────────────────────────────

async function main() {
  assertEnv();
  console.log(`\n→ Boutique : ${SHOP_DOMAIN}`);
  console.log(`→ Mode : ${PRODUCT_HANDLES.length === 0 ? `TOUT LE MAGASIN (${RECENT_PAGES * 100} avis récents max)` : `liste de ${PRODUCT_HANDLES.length} produits`} | notes >= ${MIN_RATING} | ${LIMIT} affichés`);
  console.log(`→ Avis non publiés inclus : ${INCLUDE_UNPUBLISHED ? 'OUI' : 'non'}`);
  console.log(`→ Traduction DeepL : ${DEEPL_API_KEY ? `activée (${Object.keys(TARGET_LANGS).join(', ')})` : 'DÉSACTIVÉE (pas de DEEPL_API_KEY)'}\n`);

  let all = [];
  if (PRODUCT_HANDLES.length === 0) {
    // ── MODE TOUT LE MAGASIN ──
    const raw = await fetchStoreReviews();
    all = raw
      .filter(r => r.hidden !== true) // sécurité en plus du published=true de l'API
      .map(r => cleanReview(r, { title: r.product_title, handle: r.product_handle }))
      .filter(r => r.rating >= MIN_RATING)
      .filter(r => (REQUIRE_TEXT ? r.body.length > 0 : true));
    console.log(`  ✓ magasin entier : ${all.length} avis ≥${MIN_RATING}★ (sur ${raw.length} récupérés)`);
  } else {
    // ── MODE LISTE DE PRODUITS ──
    for (const handle of PRODUCT_HANDLES) {
      try {
        const product = await resolveInternalId(handle);
        await sleep(REQUEST_DELAY_MS);
        const raw = await fetchReviews(product.id);
        const kept = raw
          .map(r => cleanReview(r, product))
          .filter(r => r.rating >= MIN_RATING)
          .filter(r => (REQUIRE_TEXT ? r.body.length > 0 : true));
        console.log(`  ✓ ${handle} : ${kept.length} avis ≥${MIN_RATING}★ (sur ${raw.length} récupérés)`);
        all = all.concat(kept);
        await sleep(REQUEST_DELAY_MS);
      } catch (err) {
        console.warn(`  ✗ ${handle} : ${err.message}`);
      }
    }
  }

  // Dédoublonnage + tri par date décroissante
  const seen = new Set();
  all = all.filter(r => (seen.has(r.id) ? false : (seen.add(r.id), true)));
  all.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));

  // Sélection avec rotation (les plus récents + tirage rotatif dans le pool)
  const final = selectWithRotation(all);

  if (!final.length) {
    console.error('\n❌ Aucun avis récupéré — on ne touche à rien (fichiers existants conservés).\n');
    process.exit(1);
  }

  const generatedAt = new Date().toISOString();

  // 1. Fichier français (source)
  const payload = {
    generated_at: generatedAt,
    count: final.length,
    min_rating: MIN_RATING,
    reviews: final,
  };
  writeFileSync(OUTPUT_FILE, JSON.stringify(payload, null, 2), 'utf8');
  console.log(`\n✅ ${final.length} avis écrits dans "${OUTPUT_FILE}".`);
  if (final[0]) console.log(`   Plus récent : ${final[0].date} — ${final[0].reviewer} (${final[0].product_title})`);

  // 2. Fichiers traduits
  if (!DEEPL_API_KEY) {
    console.log('\nℹ️  Pas de DEEPL_API_KEY : fichiers traduits non régénérés (les existants restent en ligne).');
    return;
  }

  console.log('\n🌍 Traductions :');
  const cache = loadCache();
  // On purge par rapport au POOL complet (pas aux 20 affichés) : un avis qui sort
  // de la rotation puis y revient ne sera pas retraduit.
  pruneCache(cache, all);
  let anyCacheUpdate = false;

  for (const [langKey, deeplCode] of Object.entries(TARGET_LANGS)) {
    try {
      const { reviews, cacheUpdated } = await translateReviews(final, langKey, deeplCode, cache);
      anyCacheUpdate = anyCacheUpdate || cacheUpdated;
      const file = OUTPUT_FILE.replace(/\.json$/, `.${langKey}.json`);
      writeFileSync(file, JSON.stringify({
        generated_at: generatedAt,
        lang: langKey,
        count: reviews.length,
        min_rating: MIN_RATING,
        reviews,
      }, null, 2), 'utf8');
      console.log(`  ✅ ${file}`);
    } catch (err) {
      // Fail-soft : on n'écrase PAS le fichier traduit existant si DeepL échoue
      console.warn(`  ✗ ${langKey.toUpperCase()} : ${err.message} — fichier existant conservé.`);
    }
  }

  writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 1), 'utf8');
  console.log(`\n💾 Cache de traductions à jour (${Object.keys(cache).length} entrées).`);
}

main().catch(err => {
  console.error('\n❌ Erreur fatale :', err.message, '\n');
  process.exit(1);
});
