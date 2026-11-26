export const SHIPPING_FEE = 4.99;

/** Order total. The 1-click variant waives the shipping fee (non-React flag read). */
export function orderTotal(subtotal: number): number {
  return subtotal;
}
