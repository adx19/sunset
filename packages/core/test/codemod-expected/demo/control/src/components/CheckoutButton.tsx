export function CheckoutButton({ onClick }: { onClick: () => void }) {
  return (
    <button className="primary" onClick={onClick}>
      Checkout
    </button>
  );
}
