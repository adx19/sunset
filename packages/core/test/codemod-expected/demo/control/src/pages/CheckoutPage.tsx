import { ClassicCheckout } from '../checkout/ClassicCheckout';
import type { CheckoutProps } from '../checkout/types';

export function CheckoutPage(props: CheckoutProps) {
  return <ClassicCheckout {...props} />;
}
