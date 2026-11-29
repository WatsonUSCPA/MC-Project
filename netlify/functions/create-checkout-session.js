// Stripe Checkout セッション作成
// セキュリティ方針:
//  - ブラウザから送られた価格・送料・商品名は一切信用しない
//  - 受け取るのは「商品ID・種類・数量」のみ。価格はサーバー側で商品データから取得する
//  - 生地の quantity は 50cm 単位（1=50cm, 2=1m…）。単価はサーバー上の1m価格の半額
//  - success_url / cancel_url はサイト自身のURL（環境変数）から組み立てる
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);

// 生地の商品データ（AllProducts.tsx と同じ Google Apps Script。取得とキャッシュは ../lib/products.js）
const { fetchPublicProducts } = require('../lib/products');
// レシピ（キット）データ（KitsNew.tsx と同じ Firestore の kits コレクション）
// クロバー商品の価格表（clover.co.jp の希望小売価格・税込。リポジトリに同梱した公開データ）
const CLOVER_PRODUCTS = new Map(require('../lib/clover-products.json').map((p) => [p.id, p]));
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'link-manager-f4ea8';

const MAX_LINE_ITEMS = 50;      // 1回の注文で扱う商品の種類の上限
const MAX_FABRIC_QUANTITY = 99; // 生地1種類あたりの数量上限（50cm単位、最大49.5m）
const FREE_KIT_LIMIT = 2;       // 生地を1点以上購入でレシピ2個まで無料（KitsNew.tsx のルール）

// キャンセル時に戻れるページ（これ以外はすべて /all-products）
const ALLOWED_RETURN_PATHS = [
  '/', '/all-products', '/kits', '/tools', '/influencer_subscription', '/subscription',
  '/contact', '/terms', '/privacy', '/legal',
];

const ALLOWED_ORIGINS = [process.env.URL, process.env.DEPLOY_PRIME_URL, process.env.DEPLOY_URL, process.env.SITE_URL]
  .filter(Boolean)
  .map((u) => u.replace(/\/$/, ''));

// 決済画面（最終確認画面）に出す注意書き（特定商取引法 第12条の6）
// CheckoutNotice.tsx / LegalNotice.tsx と内容をそろえる。Stripe の上限は1200文字
const CHECKOUT_NOTICE = [
  '【ご注文前にご確認ください】',
  'お届け：ご注文（決済完了）後、通常3〜5営業日以内に発送します。',
  'お支払い：クレジットカード（ご注文時に決済されます）。',
  '返品・交換：商品到着後7日以内の未使用・未開封品に限ります。お客様都合の場合の送料はお客様負担、不良品・誤配送の場合は当店負担です。',
  'キャンセル：商品発送前まで承ります。',
  '詳しくは https://mcsquareofficials.com/legal をご覧ください。',
].join('\n');

// 送料（AllProducts.tsx / ECHeader.tsx と同じルール）
const calcShipping = (subtotal) => {
  if (subtotal <= 0) return 0;
  if (subtotal < 4400) return 400;
  if (subtotal < 24200) return 900;
  return 0;
};

// "1,100円" / "¥300" / 1100 などを整数の円に変換
const parseYen = (value) => {
  const n = Number(String(value ?? '').replace(/[^\d.]/g, ''));
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : NaN;
};

// 50cm単位の個数を「50cm」「1m」「1m50cm」「2m」… と表示
const formatFabricLength = (steps) => {
  const cm = Math.max(0, Math.floor(Number(steps) || 0)) * 50;
  if (cm < 100) return `${cm}cm`;
  const meters = Math.floor(cm / 100);
  const rest = cm % 100;
  return rest === 0 ? `${meters}m` : `${meters}m${rest}cm`;
};

// サイト自身のURL（リクエスト内容からは決めない）
const getSiteUrl = () => {
  const explicit = process.env.SITE_URL; // 任意で上書き可能
  const fromNetlify = process.env.CONTEXT === 'production'
    ? process.env.URL
    : (process.env.DEPLOY_PRIME_URL || process.env.DEPLOY_URL || process.env.URL);
  const url = explicit || fromNetlify;
  if (!url) throw new Error('SITE_URL/URL is not configured');
  return url.replace(/\/$/, '');
};

const toAbsoluteImageUrl = (url, siteUrl) => {
  if (!url || typeof url !== 'string') return undefined;
  if (/^https:\/\//.test(url)) return encodeURI(decodeURI(url));
  if (url.startsWith('/Image/') || url.startsWith('Image/')) {
    return encodeURI(`${siteUrl}/${url.replace(/^\//, '')}`);
  }
  return undefined;
};

// Firestore 取得のタイムアウト
const FETCH_TIMEOUT_MS = Number(process.env.PRODUCTS_FETCH_TIMEOUT_MS || 8000);

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFabricProducts() {
  const list = await fetchPublicProducts();
  const map = new Map();
  for (const p of list) {
    const id = String(p.managementNumber);
    if (!map.has(id)) map.set(id, p); // 重複IDは最初の1件を採用
  }
  return map;
}

async function fetchKit(id) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return null;
  const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/kits/${encodeURIComponent(id)}`;
  const res = await fetchWithTimeout(url);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`kit fetch failed (${res.status})`);
  const doc = await res.json();
  const f = doc.fields || {};
  const val = (x) => (x ? (x.stringValue ?? x.integerValue ?? x.doubleValue) : undefined);
  return { id, name: val(f.name), price: val(f.price), imageUrl: val(f.imageUrl) };
}

// ブラウザから受け取った { id, type, quantity } を検証してまとめる
function normalizeRequestedItems(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { error: 'Cart is empty.' };
  }
  if (rawItems.length > MAX_LINE_ITEMS) {
    return { error: 'Too many items.' };
  }
  const merged = new Map();
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') return { error: 'Invalid item.' };
    const id = String(raw.id ?? '').trim();
    const type = raw.type === 'kit' ? 'kit' : raw.type === 'fabric' ? 'fabric' : raw.type === 'clover' ? 'clover' : null;
    const quantity = Number(raw.quantity);
    if (!id || id.length > 128 || !type) return { error: 'Invalid item.' };
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_FABRIC_QUANTITY) {
      return { error: 'Invalid quantity.' };
    }
    const key = `${type}:${id}`;
    const prev = merged.get(key);
    merged.set(key, { id, type, quantity: (prev ? prev.quantity : 0) + quantity });
  }
  const items = [...merged.values()].map((it) => (
    it.type === 'kit' ? { ...it, quantity: 1 } : it // レシピは1個まで
  ));
  if (items.some((it) => it.quantity > MAX_FABRIC_QUANTITY)) return { error: 'Invalid quantity.' };
  return { items };
}

// サーバー側で価格・送料を確定させて Stripe の line_items を作る
async function buildLineItems(requested, siteUrl) {
  const hasFabric = requested.some((it) => it.type === 'fabric');
  // 生地またはクロバー商品を1点以上買うとレシピ2個まで無料
  const qualifiesFreeKits = requested.some((it) => it.type === 'fabric' || it.type === 'clover');
  const kitIds = requested.filter((it) => it.type === 'kit').map((it) => it.id);
  // 生地データとレシピデータを並行して取得
  const [fabrics, kitList] = await Promise.all([
    hasFabric ? fetchFabricProducts() : Promise.resolve(new Map()),
    Promise.all(kitIds.map((id) => fetchKit(id))),
  ]);
  const kits = new Map(kitIds.map((id, i) => [id, kitList[i]]));

  const lineItems = [];
  let subtotal = 0;
  let freeKitsUsed = 0;

  for (const it of requested) {
    if (it.type === 'clover') {
      // クロバー商品: 価格はサーバー同梱の価格表のみから決める（送料は生地と同じルール）
      const p = CLOVER_PRODUCTS.get(it.id);
      if (!p) return { error: `Product not available: ${it.id}` };
      const unit = parseYen(p.price);
      if (!Number.isFinite(unit) || unit <= 0) return { error: `Invalid price for: ${it.id}` };
      subtotal += unit * it.quantity;
      lineItems.push({
        price_data: {
          currency: 'jpy',
          product_data: {
            name: String(p.name).slice(0, 250),
            description: `クロバー 品番: ${p.productNumber}`,
            metadata: { managementNumber: it.id, productType: 'clover' },
          },
          unit_amount: unit,
        },
        quantity: it.quantity,
      });
    } else if (it.type === 'fabric') {
      const p = fabrics.get(it.id);
      if (!p) return { error: `Product not available: ${it.id}` };
      // 価格はクライアントから受け取らず、公開商品データ（GAS）の1m単価のみを使う
      const pricePer1m = parseYen(p.price);
      if (!Number.isFinite(pricePer1m) || pricePer1m <= 0) return { error: `Invalid price for: ${it.id}` };
      if (!Number.isInteger(pricePer1m) || pricePer1m % 2 !== 0) {
        // 50cm単価が整数円にならない。黙って端数処理せず、決済を止める
        return {
          error: `生地「${p.name || it.id}」の1m価格（${pricePer1m}円）が奇数のため、50cm単位に分割できません。価格を偶数円に更新してください。`,
        };
      }
      const unit = pricePer1m / 2; // 50cmあたり（円）
      const lengthLabel = formatFabricLength(it.quantity);
      subtotal += unit * it.quantity;
      const baseDesc = p.description ? String(p.description).slice(0, 400) : `管理番号: ${it.id}`;
      lineItems.push({
        price_data: {
          currency: 'jpy',
          product_data: {
            name: `${String(p.name || it.id).slice(0, 230)}（${lengthLabel}）`,
            description: `${baseDesc}（長さ ${lengthLabel}・1mあたり ${pricePer1m}円）`,
            metadata: { managementNumber: it.id, productType: 'fabric', length: lengthLabel },
            images: toAbsoluteImageUrl(p.imageUrl, siteUrl) ? [toAbsoluteImageUrl(p.imageUrl, siteUrl)] : undefined,
          },
          unit_amount: unit,
        },
        quantity: it.quantity,
      });
    } else {
      const kit = kits.get(it.id);
      if (!kit || !kit.name) return { error: `Recipe not available: ${it.id}` };
      const listPrice = parseYen(kit.price);
      if (!Number.isFinite(listPrice)) return { error: `Invalid price for: ${it.id}` };
      const isFree = qualifiesFreeKits && freeKitsUsed < FREE_KIT_LIMIT;
      if (isFree) freeKitsUsed += 1;
      const unit = isFree ? 0 : listPrice;
      subtotal += unit;
      lineItems.push({
        price_data: {
          currency: 'jpy',
          product_data: {
            name: `${String(kit.name).slice(0, 240)}${isFree ? ' (無料)' : ''}`,
            description: `管理番号: ${it.id}`,
            metadata: { managementNumber: it.id, productType: 'kit' },
            images: toAbsoluteImageUrl(kit.imageUrl, siteUrl) ? [toAbsoluteImageUrl(kit.imageUrl, siteUrl)] : undefined,
          },
          unit_amount: unit,
        },
        quantity: 1,
      });
    }
  }

  if (subtotal <= 0) return { error: 'Order total must be greater than 0.' };

  const shipping = calcShipping(subtotal);
  if (shipping > 0) {
    lineItems.push({
      price_data: {
        currency: 'jpy',
        product_data: {
          name: '送料',
          description: '商品の配送料金',
          metadata: { managementNumber: 'shipping' },
        },
        unit_amount: shipping,
      },
      quantity: 1,
    });
  }
  return { lineItems, subtotal, shipping };
}

exports.handler = async (event) => {
  const requestOrigin = (event.headers && (event.headers.origin || event.headers.Origin)) || '';
  const headers = {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(requestOrigin) ? requestOrigin : (ALLOWED_ORIGINS[0] || ''),
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers, body: '' };
  }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers, body: JSON.stringify({ error: 'Method not allowed' }) };
  }
  if (!process.env.STRIPE_SECRET_KEY) {
    console.error('STRIPE_SECRET_KEY is not set');
    return { statusCode: 500, headers, body: JSON.stringify({ error: '決済の設定が完了していません' }) };
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch (e) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid JSON' }) };
  }

  const { items, error: itemError } = normalizeRequestedItems(body.items);
  if (itemError) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: itemError }) };
  }

  try {
    const siteUrl = getSiteUrl();
    const built = await buildLineItems(items, siteUrl);
    if (built.error) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: built.error }) };
    }

    const returnPath = ALLOWED_RETURN_PATHS.includes(body.returnPath) ? body.returnPath : '/all-products';
    const from = body.from === 'header-cart' ? 'header-cart' : 'react-cart';

    // ログには個人情報や全文を残さず、件数と金額だけを出す
    console.log('Creating Stripe session', { lineItems: built.lineItems.length, subtotal: built.subtotal, shipping: built.shipping });

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: built.lineItems,
      mode: 'payment',
      success_url: `${siteUrl}/success`,
      cancel_url: `${siteUrl}${returnPath}`,
      metadata: { from, subtotal: String(built.subtotal), shipping: String(built.shipping) },
      currency: 'jpy',
      locale: 'ja',
      shipping_address_collection: { allowed_countries: ['JP'] },
      phone_number_collection: { enabled: true }, // 配送業者への連絡用
      custom_text: { submit: { message: CHECKOUT_NOTICE } },
    });

    console.log('Stripe session created:', session.id);
    return { statusCode: 200, headers, body: JSON.stringify({ url: session.url }) };
  } catch (error) {
    console.error('Checkout error:', error && error.message);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: '決済セッションの作成に失敗しました' }),
    };
  }
};

// テスト用に内部関数を公開
exports._internal = { normalizeRequestedItems, buildLineItems, calcShipping, parseYen, CLOVER_PRODUCTS };
