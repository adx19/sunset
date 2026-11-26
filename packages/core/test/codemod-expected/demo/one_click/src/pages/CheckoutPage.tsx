import { OneClickCheckout } from '../checkout/OneClickCheckout';
import type { CheckoutProps } from '../checkout/types';

export function CheckoutPage(props: CheckoutProps) {
  return <OneClickCheckout {...props} />;
}
