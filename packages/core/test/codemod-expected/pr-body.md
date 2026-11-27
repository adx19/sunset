**Verdict: SHIP buy_now (Variant_1)** · flag `checkout_button` · experiment #2 (checkout_button) · plan `sunset-a0dc`

> buy_now beats control on purchase: +73.1% lift, 98.5% chance to win, guardrail refund_request unverified (not enough data), estimate is imprecise (95% CI [+7.1%, +139.2%]), short runtime (0 of 7 days)

This PR removes the code of **control** and **one_click (Variant_2)** and keeps **buy_now (Variant_1)** (`Buy now - free shipping`), which every user already gets from Flagsmith.

## Evidence

| Variant | Identities | Rate |
|---|---|---|
| control | 526 | 7.4% |
| buy_now (Variant_1) | 483 | 12.8% |

#### Guardrails (judged for buy_now (Variant_1))

| Guardrail | Status |
|---|---|
| refund_request | ⚠ not enough data to evaluate |

<details><summary>Risks & caveats</summary>

- Short runtime (0 of 7 days): results may still move

</details>

## Flagsmith changes

- rollout: PATCH `/api/v1/environments/{env}/experiments/2/rollout/` → 200
- complete: POST `/api/v1/environments/{env}/experiments/2/complete/` → 200
- update-flag: PATCH `/api/__future__/environments/{env}/features/2/` → 200
- ✅ **100/100 verified**: identities evaluated with the server key get `Buy now - free shipping` (50 random + 50 simulated)

## Code cleanup

- Flag reads: **4/4 resolved** to the winner
- Files changed: `src/components/CheckoutButton.tsx`, `src/lib/pricing.ts`, `src/pages/CheckoutPage.tsx`
- Files deleted: `src/checkout/ClassicCheckout.tsx`, `src/checkout/OneClickCheckout.tsx`
- Lines: **−58 / +2**
- Rules applied: dead-files, ternary, variant-map
- Kept analytics (conversion events, not experiment code): `flagsmith.trackEvent('purchase', { value: total })` at `src/lib/orders.ts:5`

Unhandled flag reads: **none**.

### Comments to review (1)

Comments are never rewritten. These still mention a removed variant and may be stale:

- `src/lib/pricing.ts:3`: “Order total. The 1-click variant waives the shipping fee.” (mentions `1-click`)

## Verify gate

- `npm run typecheck`: typecheck ✓ 3.1s
- `npm test -- --run`: test ✓ 3.9s
- `npm run build`: build ✓ 2.3s

## Audit trail

<details><summary>6 entries for plan `sunset-a0dc` (approved by adx19 at 2026-11-26 09:36:34Z)</summary>

| Time (UTC) | Actor | Action | Detail | HTTP |
|---|---|---|---|---|
| 2026-11-26 09:36:34Z | adx19 | approve | typed `buy_now` |  |
| 2026-11-26 09:36:35Z | adx19 | freeze-evidence | snapshot `900c160e218e` |  |
| 2026-11-26 09:36:36Z | adx19 | rollout | PATCH `/api/v1/environments/{env}/experiments/2/rollout/` | 200 |
| 2026-11-26 09:36:36Z | adx19 | complete | POST `/api/v1/environments/{env}/experiments/2/complete/` | 200 |
| 2026-11-26 09:36:37Z | adx19 | update-flag | PATCH `/api/__future__/environments/{env}/features/2/` | 200 |
| 2026-11-26 09:36:40Z | adx19 | verify | 100/100 identities |  |

</details>

## After merge

Run `npx sunset finalize checkout_button`: it checks that no code reads the flag any more, then archives `checkout_button` in Flagsmith.

<details><summary>Full decision memo</summary>

### Decision memo: checkout_button

#### TL;DR

The rules say ship buy_now.

#### Evidence

| Variant | Identities | Rate |
|---|---|---|
| control | 526 | 7.4% |
| buy_now (Variant_1) | 483 | 12.8% |

##### Guardrails (judged for buy_now (Variant_1))

| Guardrail | Status |
|---|---|
| refund_request | ⚠ not enough data to evaluate |

#### Risks & caveats

- Short runtime (0 of 7 days): results may still move

#### Recommendation

Ship buy_now (Variant_1).

</details>

---
_🌅 Opened by SunSet: Agents propose; only humans ship. Merging this PR is human gate #2._
