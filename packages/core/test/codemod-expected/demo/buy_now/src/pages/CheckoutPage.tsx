import { BuyNowCheckout } from '../checkout/BuyNowCheckout';
import type { CheckoutProps } from '../checkout/types';

export function CheckoutPage(props: CheckoutProps) {
  return <BuyNowCheckout {...props} />;
}
