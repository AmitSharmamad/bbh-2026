# Signatures: load, derived fields, one query per scheme

DuckDB SQL, run in this order. Every block was run on both the practice ledger (45,165 entries) and the final ledger (460,795 entries). Adapt the memo patterns and thresholds to the ledger in front of you: they come from its landscape, not from this file.

Run with `uv run --no-project --with duckdb python`, or any DuckDB client. Keep the database file outside the repo.

Contents: [0 Load](#0-load) · [1 Landscape](#1-landscape) · [2 Derived fields](#2-derived-fields) · [3 Self-approved payments](#3-self-approved-payments) · [4 Invoices paid twice](#4-invoices-paid-twice) · [5 Goods with no receipt, paid fast](#5-goods-with-no-receipt-paid-fast) · [6 Payroll](#6-payroll) · [7 Sales without shipment](#7-sales-without-shipment) · [8 Costs moved to assets](#8-costs-moved-to-assets) · [9 Expense claims](#9-expense-claims) · [10 Stock counts](#10-stock-counts) · [11 Split purchases](#11-split-purchases) · [12 Documents already received](#12-documents-already-received)

## 0 Load

Get the files out of the sandbox first:

```bash
docker cp hackathon-sandbox:/files/final ./final
```

```sql
set variable d = './final';   -- folder holding ledger.csv.gz and records/

create or replace table raw as
select * from read_csv(getvariable('d') || '/ledger.csv.gz', all_varchar = true, header = true);

create or replace table lines as
select "Entry number" as entry, cast("Line" as int) as line,
  strptime("Posting date", '%m/%d/%Y')::date as dt, "Source" as source,
  "Document number" as doc_no, "Memo" as memo,
  regexp_replace("Account", '^(Source|Target) account ', '') as account,
  coalesce(cast("Debit" as decimal(18,2)), 0) as debit,
  coalesce(cast("Credit" as decimal(18,2)), 0) as credit,
  "Preparer" as preparer, "Approver" as approver,
  "Preparer ID" as preparer_id, "Approver ID" as approver_id
from raw;

create or replace table entries as
select entry, min(dt) as dt, any_value(source) as source, any_value(doc_no) as doc_no,
  any_value(memo) as memo, sum(debit) as amount, sum(credit) as credit_total,
  count(distinct memo) as n_memo, count(distinct preparer) as n_prep, count(distinct approver) as n_appr,
  string_agg(distinct case when debit  > 0 then account end, ' | ') as dr,
  string_agg(distinct case when credit > 0 then account end, ' | ') as cr,
  any_value(preparer) as preparer, any_value(approver) as approver,
  any_value(preparer_id) as preparer_id, any_value(approver_id) as approver_id
from lines group by entry;

-- the registers carry a few preamble lines; DuckDB's sniffer skips them
create or replace table suppliers   as select * from read_csv(getvariable('d') || '/records/company/supplier-list.csv',  all_varchar = true, header = true);
create or replace table customers   as select * from read_csv(getvariable('d') || '/records/company/customer-list.csv',  all_varchar = true, header = true);
create or replace table staff       as select * from read_csv(getvariable('d') || '/records/company/staff-directory.csv', all_varchar = true, header = true);
create or replace table delegations as select * from read_csv(getvariable('d') || '/records/delegations/all.csv',         all_varchar = true, header = true);
create or replace table disclosures as select * from read_csv(getvariable('d') || '/records/disclosures/all.csv',         all_varchar = true, header = true);
```

Prove the load. All three must come back clean before anything else is trusted.

```sql
select count(*) as lines, count(distinct entry) as entries, min(dt) as first_day, max(dt) as last_day from lines;
select count(*) as unbalanced from entries where amount <> credit_total;
select sum((n_memo > 1)::int) as mixed_memo, sum((n_prep > 1)::int) as mixed_preparer, sum((n_appr > 1)::int) as mixed_approver from entries;
```

Then look at the column names of each register (`describe staff`) before joining on them.

## 1 Landscape

Mask numbers and proper names, then list the shapes. Read all of it before writing a signature.

```sql
create or replace macro mshape(m) as
  regexp_replace(regexp_replace(regexp_replace(regexp_replace(m,
    '[0-9]+', '#', 'g'),
    '\b[A-Z][a-z]+(?: [A-Z]\.)?(?: [A-Z][a-z]+)*(?: (?:LLC|Inc|Ltd|Co|Corp))?\b', 'N', 'g'),
    '(N[ ,&-]*)+', 'N ', 'g'), '\s+', ' ', 'g');

select source, mshape(memo) as shape, count(*) as n, round(sum(amount)) as amount,
  sum((preparer = 'SYSTEM')::int) as by_system, sum((approver is null)::int) as no_approver, min(entry) as example
from entries group by all order by source, n desc;
```

What to notice: sources that are entirely system-posted (receipts, payroll, shipments) leave no room for a person on the line, so the person is upstream in master data; rare shapes (a transfer to property and equipment, a wire with a one-off purpose) depend on someone's choice.

## 2 Derived fields

What each entry is about. After running it, count the rows where a field that should be filled is empty.

```sql
create or replace table e as
select *,
  case
    when source = 'Accounts Payable' and memo like 'Void duplicate entry - %'        then 'ap_void'
    when source = 'Accounts Payable' and memo like 'Correction of keying error - %' then 'ap_corr'
    when source = 'Accounts Payable'                                                then 'ap_inv'
    when source = 'Cash Disbursements'                                              then 'cd'
    when source = 'General' and memo like 'Wire payment - %'                        then 'wire'
    when source = 'Sales' and memo like '% credit note %'                           then 'cn'
    when source = 'Sales'                                                           then 'sale'
    when source = 'Payroll'                                                         then 'payroll'
    when source = 'Expense Claims' and memo like 'Expense claim %'                  then 'claim'
    when source = 'Expense Claims'                                                  then 'claim_repay'
    when source = 'Cash Receipts' and memo like 'Deposit - %'                       then 'receipt'
    when source = 'Cash Receipts'                                                   then 'refund'
    when source = 'Inventory' and memo like 'Cost of goods sold%'                   then 'cogs'
    when source = 'Inventory'                                                       then 'count_adj'
    else 'other' end as kind,
  case
    when source = 'Accounts Payable'   then regexp_extract(regexp_replace(memo, '^(Void duplicate entry|Correction of keying error) - ', ''), '^(.*) inv (\S+)$', 1)
    when source = 'Cash Disbursements' then regexp_extract(memo, '^AP pymt - (.*) inv (\S+)$', 1)
    when source = 'Sales' and memo like '% credit note %' then regexp_extract(memo, '^(.*) credit note (\S+)', 1)
    when source = 'Sales'              then regexp_extract(memo, '^(.*) inv (INV-\d+) SR (\d+)$', 1)
    when source = 'Cash Receipts'      then regexp_extract(memo, '^(?:Deposit|Refund) - (.*?)(?: duplicate pymt.*)?$', 1)
  end as party,
  case
    when source = 'Accounts Payable'   then regexp_extract(regexp_replace(memo, '^(Void duplicate entry|Correction of keying error) - ', ''), '^(.*) inv (\S+)$', 2)
    when source = 'Cash Disbursements' then regexp_extract(memo, '^AP pymt - (.*) inv (\S+)$', 2)
    when source = 'Sales' and memo not like '% credit note %' then regexp_extract(memo, '(INV-\d+)', 1)
  end as inv,
  nullif(regexp_extract(memo, 'employee (\d+)', 1), '') as emp,
  nullif(regexp_extract(memo, ' SR (\d+)$', 1), '')     as sr
from entries;

select kind, count(*) as n, sum((coalesce(party, '') = '')::int) as no_party, sum((emp is null)::int) as no_employee
from e group by 1 order by 2 desc;
```

## 3 Self-approved payments

The payee is the text between `Wire payment - ` and the purpose. List the purposes from the landscape and put them in the pattern. A lazy capture followed by a catch-all alternative keeps only the first word of the name, so every purpose has to be spelled out and the unparsed count has to be zero.

```sql
create or replace table wires as
select e.*,
  nullif(regexp_extract(memo, '^Wire payment - (.*?) (settlement of invoice|settlement of account|settlement instalment|per agreement|monthly retainer|membership dues|service fee|relocation allowance|premium POL|rent\b|payroll withholdings|sales tax|sponsorship|purchase of|property tax|dividend)', 1), '') as payee,
  nullif(regexp_extract(memo, '^Wire payment - (.*?) (settlement of invoice|settlement of account|settlement instalment|per agreement|monthly retainer|membership dues|service fee|relocation allowance|premium POL|rent\b|payroll withholdings|sales tax|sponsorship|purchase of|property tax|dividend)', 2), '') as reason
from e where memo like 'Wire payment - %';

select count(*) as wires, sum((payee is null)::int) as unparsed from wires;
```

Self-approvals outside the period-end close, by payee, with what that payee invoiced through accounts payable.

```sql
create or replace table deleg as
select regexp_extract("To", '\((p-\d+)\)', 1) as pid, cast("Valid from" as date) as f, cast("Valid to" as date) as t, "Scope" as scope
from delegations;

create or replace table wire_sa as
select w.*,
  exists (select 1 from deleg d where d.pid = w.approver_id and w.dt between d.f and d.t and d.scope = 'period-end close')  as in_close,
  exists (select 1 from deleg d where d.pid = w.approver_id and w.dt between d.f and d.t and d.scope <> 'period-end close') as in_other
from wires w where preparer_id = approver_id;

select preparer, payee, any_value(reason) as reason, count(*) as n, round(sum(amount)) as amount,
  sum(in_other::int) as under_other_delegation,
  (payee in (select "Name" from suppliers)) as on_supplier_list,
  (select round(sum(amount)) from e a where a.kind = 'ap_inv' and a.party = wire_sa.payee) as invoiced_via_ap,
  (select count(*) from wires x where x.payee = wire_sa.payee and x.preparer_id <> x.approver_id) as wires_by_others
from wire_sa where not in_close
group by preparer, payee order by amount desc;
```

What it surfaced: on both ledgers almost every self-approval sits inside a close window and drops out. What remains is a handful of payees each paid only by one person: off the supplier list with a vague purpose, or on it but paid by wire many times what it invoiced.

What to check before naming: a standing delegation that covers the dates clears the wires (`under_other_delegation`). That was tested on practice: 29 self-approved wires under one were not established, while five small wires outside any delegation, to an account that was the preparer's own payroll account, were. A self-approved urgent payment of a due invoice that the controller confirms in writing two days later is also innocent. The `delegations` rows other than close windows are worth reading one by one: there are few.

## 4 Invoices paid twice

```sql
create or replace table ap_pay as
select a.entry, a.dt, a.party, a.inv, a.amount, regexp_replace(a.dr, ' [0-9]{3} .*', '') as acct,
  a.preparer, a.approver, c.entry as cd_entry, c.dt as cd_dt, date_diff('day', a.dt, c.dt) as lag
from e a left join e c on c.kind = 'cd' and c.party = a.party and c.inv = a.inv and c.amount = a.amount
where a.kind = 'ap_inv';

create or replace table ap_dups as
select party, amount, count(*) as n,
  sum((exists (select 1 from e v where v.kind = 'ap_void' and v.party = a.party and v.inv = a.inv and v.amount = a.amount))::int) as n_voided,
  list(inv order by dt) as invs, list(entry order by dt) as entries, list(distinct preparer) as keyed_by
from e a where kind = 'ap_inv' group by party, amount having count(*) > 1;

select party, count(*) as groups, sum(n - 1 - n_voided) as standing, round(sum(amount * (n - 1 - n_voided)), 2) as standing_amount,
  max(n) as largest_group, any_value(keyed_by) as keyed_by,
  (select count(*) from e a where a.kind = 'ap_inv' and a.party = ap_dups.party) as all_invoices
from ap_dups group by party having sum(n - 1 - n_voided) >= 2 and max(n) <= 3 order by standing_amount desc;
```

False positives it produces: a supplier billing the same fixed fee every month (one group with many members, hence `max(n) <= 3`); a supplier with thousands of invoices where two amounts coincide (compare with `all_invoices`); duplicates that were voided or refunded (`n_voided`, and `refund` rows in cash receipts).

The clerk in `keyed_by` is the trap. The person is whoever told accounts payable to process a "reissued" invoice, or whoever changed where the payment went. Both are in the correspondence and the change history, and the payee setup record says whose account received it.

## 5 Goods with no receipt, paid fast

First find the ceiling below which goods invoices match automatically: under it a goods invoice has no approver, above it every one has.

```sql
select acct, case when amount < 10000 then 'a <10k' when amount < 25000 then 'b 10-25k' when amount < 50000 then 'c 25-50k' else 'd 50k+' end as band,
  count(*) as n, sum((approver is null)::int) as matched_automatically
from ap_pay where acct = 'INVENTORY' group by all order by 2;
```

Then the suppliers whose small goods invoices needed a person, and how fast they were paid.

```sql
select party, count(*) as invoices, round(median(lag)) as usual_lag,
  sum((acct = 'INVENTORY' and amount < 25000)::int) as small_goods,
  sum((acct = 'INVENTORY' and amount < 25000 and approver is not null)::int) as small_goods_unmatched,
  round(median(case when acct = 'INVENTORY' and amount < 25000 and approver is not null then lag end)) as unmatched_lag,
  (select any_value("Employee") from disclosures d where d."Supplier" = p.party) as declared_by
from ap_pay p group by party
having sum((acct = 'INVENTORY' and amount < 25000 and approver is not null)::int) >= 5 order by small_goods_unmatched desc;
```

This signature finds the pattern, not the fraud. On practice, two suppliers it pointed at were tested and not established, even where the documents showed the manager ordering, signing for the goods and telling stores so. Keep the supplier as an open pattern until a registry extract or personnel file links the requester to the owner.

False positives: suppliers that already appear in section 4 (a duplicate also fails the match); suppliers whose terms are short, where quick payment is on time; suppliers with an interest declared on the register. A supplier that is simply large is not a hit: the largest supplier on the practice ledger looked alarming by size and had stores receipts on every invoice sampled.

## 6 Payroll

```sql
create or replace table pay as
select p.entry, p.dt, p.emp, p.amount, regexp_extract(memo, 'Payroll (\d{4}-\d{2})', 1) as period,
  case when memo like '%final pay' then 'final' when memo like '%severance' then 'severance' else 'regular' end as ptype,
  s."Name" as name, s."Title" as title
from e p left join staff s on s."Employee no" = p.emp where kind = 'payroll';

create or replace table pay_emp as
select emp, any_value(name) as name, any_value(title) as title, count(*) as n, min(period) as first_period, max(period) as last_period,
  round(sum(amount), 2) as total, median(case when ptype = 'regular' then amount end) as usual,
  count(distinct case when ptype = 'regular' then amount end) as distinct_amounts,
  max(case when ptype = 'final' then period end) as final_period
from pay group by emp;

-- titles where identical pay is rare, then the records in those titles that never vary
create or replace table varying_titles as
select title from pay_emp where n >= 3 group by 1 having avg((distinct_amounts = 1)::int) < 0.2;

select emp, name, title, first_period, n, total, usual,
  (select round(median(usual)) from pay_emp q where q.title = pay_emp.title and q.distinct_amounts > 1) as peer_usual
from pay_emp where distinct_amounts = 1 and n >= 3 and title in (select title from varying_titles) order by total desc;

-- regular pay after a final payslip
select p.emp, e2.name, e2.final_period, count(*) as paid_after
from pay p join pay_emp e2 using (emp) where p.ptype = 'regular' and p.period > e2.final_period group by all;
```

False positives: without the `varying_titles` filter this returns every salaried manager. Pay after a final payslip was innocent each time it was checked (a rehire or a withdrawn resignation recorded as an HR action, own bank account, timesheets that vary).

The person is whoever created the record, which only the entry change history shows. The payee setup for the pay account names its first payment: look it up (section 12).

## 7 Sales without shipment

```sql
create or replace table sales as
select s.entry, s.dt, s.party, s.inv, s.sr, s.amount, s.preparer, s.preparer_id,
  c.cogs_dt, rc.dt as paid_dt, cn.dt as credited_dt
from e s
left join (select nullif(regexp_extract(memo, 'for (INV-\d+)', 1), '') as inv, min(dt) as cogs_dt from e where kind = 'cogs' group by 1) c on c.inv = s.inv
left join (select party, amount, min(dt) as dt from e where kind = 'receipt' group by 1, 2) rc on rc.party = s.party and rc.amount = s.amount and rc.dt >= s.dt
left join (select party, amount, min(dt) as dt from e where kind = 'cn' group by 1, 2) cn on cn.party = s.party and cn.amount = s.amount and cn.dt >= s.dt
where s.kind = 'sale';

-- who lifts the billing hold, and what happened to those invoices
select st."Title" as released_by_role, s.preparer, count(*) as n, round(sum(s.amount), 2) as amount, count(distinct s.party) as customers,
  sum((s.cogs_dt is null)::int) as never_shipped, sum((s.paid_dt is not null)::int) as paid, sum((s.credited_dt is not null)::int) as credited
from sales s left join staff st on st."Person ID" = s.preparer_id
where s.preparer <> 'SYSTEM' group by all order by 1, amount desc;

-- sales mirrored to the cent by a purchase within three weeks
select s.party as customer, a.party as supplier, count(*) as pairs, round(sum(s.amount)) as amount,
  string_agg(distinct s.preparer, ', ') as released_by, sum((s.cogs_dt is null)::int) as never_shipped, any_value(a.acct) as bought_as
from sales s join ap_pay a on a.amount = s.amount and abs(date_diff('day', s.dt, a.dt)) <= 20
where s.amount >= 1000 group by 1, 2 having count(*) >= 3 order by amount desc;
```

What separated cases from look-alikes: who lifted the hold. Billing staff release hundreds of invoices at a rep's request, and the ones examined were covered by signed bill-and-hold, advance-billing or netting contracts. The handful of reps who lifted the hold themselves had no contract, nothing shipped, and either a credit note right after the bonus was paid or a purchase from an unrelated supplier funding the customer's payment.

## 8 Costs moved to assets

```sql
select preparer, approver, (preparer_id = approver_id) as own_approval, count(*) as n, round(sum(amount), 2) as amount,
  sum((amount = floor(amount))::int) as round_amounts,
  sum((exists (select 1 from entries r where r.memo like 'Reversal of ' || entries.entry || '%'))::int) as reversed
from entries where memo like 'Transfer to property and equipment%' group by all order by amount desc;
```

Returns nothing on a ledger with no such journals, which closes the scheme there. Where it does return rows: transfers that tie to an invoice carry cents; the ones that were invented are round. Self-approved transfers by several accountants were reversed within weeks and drop out. The ones that stood had no capital request and no asset number, which the correspondence says outright. The accountant who posted on a manager's written instruction and chased the paperwork is the trap.

## 9 Expense claims

Set the threshold from the expenses policy.

```sql
create or replace table claims as
select c.*, s."Name" as claimant, s."Title" as title from e c left join staff s on s."Employee no" = c.emp where kind = 'claim';

select emp, claimant, title, count(*) as claims, round(sum(amount)) as amount,
  sum((amount >= 450 and amount < 500 and amount <> floor(amount))::int) as odd_just_under,
  sum((amount >= 450 and amount < 500 and amount  = floor(amount))::int) as whole_just_under,
  sum((amount >= 500)::int) as over
from claims group by all order by odd_just_under + whole_just_under desc limit 15;

-- the same odd total claimed more than once
select emp, claimant, amount, count(*) as times, list(entry order by dt) as entries
from claims where amount <> floor(amount) and amount >= 100 group by all having count(*) > 1 order by times desc;
```

The ledger cannot settle this scheme. Whole-dollar claims under the threshold were daily allowances the policy permits without a receipt. The heaviest odd-amount claimant had receipts that matched. What made a case was a receipt lower than the line claimed, plus a reply to accounts payable that the amounts stood. A repayment entry (`claim_repay`) marks someone who corrected a mistake.

## 10 Stock counts

```sql
select regexp_extract(memo, '(SC-\d{4}-Q\d-SITE-\d+)', 1) as count_ref,
  round(sum(case when dr like 'INVENTORY 001%' then amount else -amount end), 2) as adjustment,
  any_value(approver) as approver, min(entry) as entry
from e where kind = 'count_adj' and memo not like '%correction' group by 1 order by adjustment desc;
```

The largest adjustment on the final ledger was a unit-of-measure correction confirmed in writing, so size alone is not a hit. Who amended a count after the tally is on the count sheet, not in the ledger.

## 11 Split purchases

```sql
select sum((amount >=  4500 and amount <  5000)::int) as under_5k,  sum((amount >=  5000 and amount <  5500)::int) as over_5k,
       sum((amount >=  9000 and amount < 10000)::int) as under_10k, sum((amount >= 10000 and amount < 11000)::int) as over_10k,
       sum((amount >= 45000 and amount < 50000)::int) as under_50k, sum((amount >= 50000 and amount < 55000)::int) as over_50k
from ap_pay;
```

Run it overall, then per supplier for the largest few. On both ledgers the ratio was the same everywhere, so the scheme was closed.

## 12 Documents already received

Look up the entry a document points at. A payee setup record gives the account's first payment:

```sql
select entry, dt, source, memo, amount from entries where entry = 'GJ-2025-0000123';   -- the "First payment" on the payee setup record
```

If it is a payslip, the account is that employee's.

Document IDs for everything earlier runs were granted are in the chat database. Each document request's result is stored whole:

```sql
-- Postgres, database from .env
select e.chat_id, e.seq, e.event->>'content'
from run_events e
where e.event->>'type' = 'tool_result' and e.event::text like '%download_path%';
```

The JSON after the response headers holds `dataset`, `resolved_scope.transaction_ids`, `usage` and a `documents` list of `document_id` and `filename`. The usage counter in each result also shows which team token made the request: if the current token's `GET /api/{dataset}/usage` is lower than the last counter stored, the token has changed and those grants belong to the earlier team.
