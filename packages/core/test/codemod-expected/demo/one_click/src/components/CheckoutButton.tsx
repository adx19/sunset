export function CheckoutButton({ onClick }: { onClick: () => void }) {
  return (
    <button className="primary" onClick={onClick}>
      1-click buy
    </button>
  );
}
