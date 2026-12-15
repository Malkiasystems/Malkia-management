-- Data correction, applied to the live database on 15 Dec 2026 (already run).
--
-- Supplier: Malkia Brands LTD. Payment PAY-10-0117 (10 Aug 2026, TZS 26,750,000)
-- reduced the supplier balance but was never matched to a bill, so all five
-- bills still showed fully unpaid: open bills 129,890,229.24 against a statement
-- of 103,140,229.24. post_trade_voucher refuses "oldest open bills first" while
-- those two differ, which blocked the next payment.
--
-- The payment is matched to the oldest bill, PUR-10-0002 (20 Jul 2026,
-- 43,021,500), leaving 16,271,500 to pay on it. Subledger only: no journal,
-- no account balance and no supplier balance changes.
-- Guarded so it can only run once, against exactly the state described.

update vendor_ledger_entries set remaining_amount = remaining_amount - 26750000
where id = 'eed4486c-bf63-440e-b032-cef33ea51bf5'
  and supplier_id = 'ef81d3f9-bd6f-458d-a74f-9c324351e7ca'
  and document_ref = 'PUR-10-0002' and is_open and remaining_amount = 43021500.00
  and exists (select 1 from vendor_ledger_entries p
              where p.supplier_id = 'ef81d3f9-bd6f-458d-a74f-9c324351e7ca' and p.document_ref = 'PAY-10-0117'
                and p.amount_tzs = -26750000 and p.remaining_amount = 0 and not p.is_open);
