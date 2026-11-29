/** 生地の販売単位: 価格は1mあたり。購入は50cm単位（数量1 = 50cm）。 */

export const FABRIC_STEP_CM = 50;
export const FABRIC_DEFAULT_STEPS = 2; // 商品ページの初期選択: 1m
export const FABRIC_MAX_STEPS = 99; // 49.5m

export type FabricUnit = '50cm';

export function parseYen(value: string | number | undefined): number {
  const n = Number(String(value ?? '').replace(/[^\d.]/g, ''));
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** 50cm単位の個数を「50cm」「1m」「1m50cm」「2m」… と表示する */
export function formatFabricLength(steps: number): string {
  const safe = Math.max(0, Math.floor(Number(steps) || 0));
  const cm = safe * FABRIC_STEP_CM;
  if (cm < 100) return `${cm}cm`;
  const meters = Math.floor(cm / 100);
  const rest = cm % 100;
  return rest === 0 ? `${meters}m` : `${meters}m${rest}cm`;
}

/**
 * 小計 = 1mあたり価格 × (長さm) = pricePer1m × steps / 2。
 * 1m価格が奇数だと50cm分が整数円にならないため、呼び出し側で偶数か確認すること。
 */
export function fabricLineTotal(pricePer1m: number, steps: number): number {
  return (pricePer1m * steps) / 2;
}

export function isEvenYen(pricePer1m: number): boolean {
  return Number.isInteger(pricePer1m) && pricePer1m % 2 === 0;
}

export interface PricedCartItem {
  price: string | number;
  quantity: number;
  productType?: 'fabric' | 'kit' | 'clover' | string;
}

export function itemLineTotal(item: PricedCartItem): number {
  const unit = parseYen(item.price);
  if (item.productType === 'fabric') {
    return fabricLineTotal(unit, item.quantity);
  }
  return unit * item.quantity;
}
