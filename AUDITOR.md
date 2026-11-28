# AUDITOR.md — Autonomous Forensic Ledger Research Architecture

This document captures the architectural blueprint and reasoning methodology for an autonomous General Ledger (GL) fraud investigation agent. The goal is to investigate **any** double-entry ledger (100k–50M+ rows) **without scanning all raw records in an LLM** and **without hardcoding company-specific fraud rules**.

---

## 1. Why Naive Approaches Fail

### A. Why Bottom-Up LLM Map-Reduce Fails
Summarizing individual transactions → claims → users → org scales as `O(rows)` in token cost and **destroys weak signals before they aggregate**:
- A single `\$470.00` travel reimbursement looks 100% compliant in isolation and gets summarized as "normal" at the transaction/claim level — unless you **already discovered from the top down** that the approver's empirical limit is `\$500.00` and 73 of that user's 103 claims sit in `[\$450, \$500)` in exact whole dollars.
- One employee having 11 claims near `\$499` looks borderline at the user level — until an org-level approver view reveals **5 different subordinates under the same manager** all exhibit the exact same cliff-hugging pattern (`27%` vs. `~4%` org baseline).

### B. Why Pure Bottom-Up Brute-Force Rules Fail on Unseen Ledgers
SQL/Python is unbeatable at `O(N)` counting and joins, **once it knows what to parse and test**. On an unfamiliar ledger export, blind rule scripts fail in four ways:
1. **Dead or Misleading Columns:** Export columns like `Parent line ID` may be 100% self-referential (`Parent line ID == Line ID`), while `Preparer ID` in Accounts Payable reflects 2 back-office data-entry clerks rather than the 300+ economic vendors.
2. **Unparsed Domain Semantics in Free Text:** True entities (`employee 770089`, `SR 541303`, `<Vendor> inv <Doc>`) and critical state-machine transitions (`"final pay"`, `"Reversal of GJ-..."`, `"for INV-..."`, `"Void duplicate"`, `"per agreement"` vs. `"settlement of account"`) live inside free-text `Memo` and `Document number` fields.
3. **90%+ Statistical False Positives:** Exhaustive anomaly rules drown auditors in benign business mechanics:
   - High-frequency, multi-tier invoices from a company's largest legitimate raw-material supplier.
   - Early-January cash disbursements paying off prior-year `01/01` opening `Accounts Payable` balances.
   - Human-prepared `Sales` entries that are routine, manager-approved `CN-` credit notes.
   - 20x January `Payroll` spikes that turn out to be annual sales commissions for `SR` Sales Reps with multi-million-dollar prior-year `Sales`.
4. **Disconnected Alert Tables:** Four separate rule tables flag a self-approval, an unmatched wire, a high-volume preparer, and a frequent `(Preparer, Approver)` pair without recognizing they are **one unified scheme**.

### C. Why a Single Open-Ended Agent Prompt Also Fails
Dropping an LLM onto SQL with *"explore the data and find fraud"* fails due to:
1. **Satisficing / Early Stopping:** Finding 2 obvious schemes and stopping before checking `Payroll` post-termination timelines or `Inventory` stock-count shrinkage.
2. **Silent SQL / Regex Zeroes:** Writing a slightly broken regex or date parser that returns `0 rows` and assuming the ledger is clean.
3. **Confirmation Bias:** Escalating statistical spikes (like January sales commissions) without attempting to falsify them against other modules.

---

## 2. Core Design: Hybrid Universal Algorithm + State-Gated Research Loop

We combine **deterministic SQL/graph compression (~60%)** with **adversarial agentic reasoning (~40%)**:

```text
Raw Ledger CSV -> DuckDB (raw_lines)
   │
   ▼
[Stage 1: The Cartographer] ──► Profile schema, sample Memos, materialize SQL Views
   │                            (v_entries, v_entities, v_control_norms) + Coverage Gate
   ▼
[Stage 2: The Hunter] ────────► Exhaustive Abstraction SQL across Source × Levels (L1–L4)
   │                            (<=50 summary rows/query) -> Candidate Anomalies + Matrix Gate
   ▼
[Stage 3: The Skeptic] ───────► Mandatory 4-Point Chain-Check Falsification via SQL
   │                            (Opening rollover / Void-Reversal / Cross-module / Fulfillment)
   ▼
[Stage 4: The Investigator] ──► Merge Survivors into Connected Cases -> Inspect Raw Entry Lines
                                -> Final Attribution (Flagged Accounts, Actors, $ Impact, IDs)
```

**Golden Rule:** The LLM is **banned from reading bulk raw ledger lines** during exploration. Every exploratory SQL query is hard-capped at `<= 50` output rows (returning `total_row_count` alongside truncated results), forcing the agent to reason over **aggregates, distributions, anti-joins, and graph summaries** until Stage 4.

---

## 3. Step 0: The 5 Irreducible Ledger Primitives

Before hunting fraud, Stage 1 resolves five universal abstractions over any double-entry ledger:

1. **Atomic Entry (`entry_id`):** Collapse balanced double-entry lines (`Entry number`, where $\sum \text{Debit} = \sum \text{Credit}$) into one record: `(posting_date, source, total_amount, dr_accounts, cr_accounts, preparer_id, approver_id, doc_no, memo)`.
2. **Process Signature (`source`, `dr_accounts -> cr_accounts`):** Captures the exact accounting transition (e.g., AP Bill, AP Disbursement, Direct GL Wire, Product Sale, COGS Shipment, Expense Claim, Accrual, Reversal, Reclass).
3. **Role-Resolved Actor (`who`):** Separates the **system operator** (`Preparer` / `Approver` / `SYSTEM`) from the **economic subject / counterparty** parsed from `Memo` (`employee_id`, `vendor`, `customer`, `sales_rep`, `payee`). Bridges shared IDs across modules (e.g., `SR 541303` in `Sales` == `employee 541303` in `Payroll` & `Expense Claims` == `Preparer ID` in T&E).
4. **Cross-Entry Link Keys (`link_keys`):** Extracted reference tokens (`INV-`, `DN-`, `EC-`, `GJ-`, `SC-`, `<vendor> + <inv>`, `employee <id>`) after empirically testing whether explicit foreign keys like `Parent line ID` carry real lineage.
5. **Empirical Policy Norms (`v_control_norms`):** Learned directly from the ledger's own distributions per `Process Signature`:
   - Automated (`SYSTEM`) vs. human preparation ratio.
   - Observed `MIN(amount)` and `MAX(amount)` per `(source, dr_accounts, approver_id)` — automatically uncovering approval cliffs (e.g., `\$500`, `\$10k`, `\$25k`, `\$50k`, `\$250k`) without external policy docs.

---

## 4. Account Triage & The 4-Level Fraud Classification

### Account-Level Risk Triage (Flagging Suspect GL Accounts First)
Across the Chart of Accounts (typically 30–100 accounts), the agent prioritizes accounts exhibiting four structural smells:
1. **Dual-Channel / Subledger Bypass:** Accounts normally fed via `AP` or `AR` that *also* take direct manual `General` entries against `CASH` (e.g., `PROF FEES`, `REPAIRS`, `MARKETING`, `OFFICE`, `RENT`, `UTILITIES`).
2. **Control-Override Density:** Accounts with self-approvals (`Preparer == Approver`), missing approvers above peer cliffs, or human postings in `SYSTEM`-dominated channels (`SERVICE REVENUE`, `ACCRUED`, `CASH`).
3. **Broken Paired-Account Conservation:** Divergence between naturally coupled accounts (`Product Sales` vs. `COGS` shipments; `Wages` vs. active post-termination headcount; `Accruals` vs. next-month `Reversals`; `AR` vs. `Cash Receipts`).
4. **Sharp Approval-Cliff Exposure:** Discretionary accounts sitting under low manager caps (`\$500` T&E, `\$10k` OpEx AP) with high transaction velocity (`TRAVEL`, `MEALS`, `OFFICE`).

### The 4 Fraud Levels & Minimum Abstraction Buckets (12 Buckets Total)

#### Level 1: Transaction-Level Fraud *(1 atomic `Entry number` in isolation)*
*Principle:* Every `Process Signature` has a normal governance and account-pairing envelope; a standalone entry is suspect when it violates its own process invariant.
1. **Governance / SoD Overrides:** `preparer_id = approver_id` (non-empty), missing `approver_id` above that signature's empirical unapproved max, or human `preparer_id` inside a `>90% SYSTEM` source.
2. **Rare / Bypass Account Transitions:** `(source, dr_accounts, cr_accounts)` signatures representing `< 1%` of `source`, or direct `DR Expense -> CR Cash` / manual `Revenue` entries bypassing subledgers.
3. **Point Outliers:** Extreme amount z-scores within a `Process Signature`, exact round-dollar manual postings, or weekend/holiday/period-close manual entries.

#### Level 2: Claim / Cross-Transaction Fraud *(1 business lifecycle across 2+ entries)*
*Principle:* Double-entry workflows are finite state machines. Cancel out complete, balanced lifecycles and bucket **only broken chains / orphans**.
1. **Unbacked Outflows ("Pay without Subledger Trail"):** Cash outflows (`CR Cash`) where the payee/document has `0` upstream `Accounts Payable` bills (e.g., off-AP `"per agreement"` / `"retainer"` wires or unmatched disbursements).
2. **Unfulfilled / Unreversed Bookings ("Book without Completion"):**
   - `Product Sales` (`INV-`) with `0` matching `Inventory` (`DN-`) shipments.
   - Customers with `Sales` and `0` `Cash Receipts` (or abnormal post-close `CN-` credit-note reversals).
   - `Accruals` without next-period `Reversals`.
3. **Duplicate or Post-Terminal Events:** Duplicate `(counterparty, doc_no/amount)` postings, or `Payroll` / `Expense Claims` posted *after* a terminal lifecycle event (`"final pay"`, `"severance"`, `"void"`).

#### Level 3: User-Level Fraud Across Multiple Claims *(1 economic actor's time-series)*
*Principle:* Bind "user" to the cycle's true actor (`employee_id` in T&E/Payroll, `sales_rep` in Sales, `preparer_id` in manual GL — *never* raw AP data-entry clerks). Multi-claim fraud evades per-entry caps via repetition.
1. **Threshold-Cliff Structuring & Splitting:** Actors with an abnormal fraction of entries in `[0.85 * T, T)` right below an empirical approval cliff `T`, **or** multiple claims within `<= 3` days whose sum exceeds `T`.
2. **Synthetic Amount Distributions:** Abnormal exact whole-dollar (`.00`) rates, repeated identical amounts, or low last-digit entropy relative to role peers.
3. **Peer-Normalized Volume / Trajectory Outliers:** `> 3σ` outliers vs. role peers on claim count, total spend, period-over-period wage/spend jumps, void/credit-note rates, or repeated self-approvals.

#### Level 4: Org-Level Fraud Across Multiple Users *(Tripartite Graph: `Actor ↔ Approver ↔ Counterparty`)*
*Principle:* Collusion, rubber-stamping managers, and shell-vendor rings concentrate risk on **shared graph hubs, exclusive dyads, and shadow counterparties**.
1. **Approver Collusion / Rubber-Stamp Hubs:** Group across *all* subordinates under each `Approver`: flag approvers whose subordinate pool has a spike in `[0.85 * T, T)` cliff claims, overrides, or off-subledger approvals relative to peer approvers.
2. **Exclusive Dyads, Reciprocal Loops & Related Parties:** High-exclusivity `(Actor -> Approver)` routing, mutual cross-approval cycles (`A -> B` and `B -> A`), and shared identity tokens (e.g., matching surnames between internal actor and external payee).
3. **Shared Shadow Counterparties & Coordinated Spikes:** External counterparties paid by multiple internal users exclusively outside `AP`/`AR` (especially lacking corporate suffixes like `Inc`/`LLC`/`Ltd`/`Co`), multi-site inventory shrinkage spikes, or synchronized period-end manual adjustments.

---

## 5. Exact Stage-by-Stage Agent Instructions & Hard Gates

### Stage 1: The Cartographer *(Schema Discovery & SQL View Materialization)*
- **Allowed Actions:** Profile table counts, date bounds, opening balances, column cardinalities, ID self-equality (`Parent line ID == Line ID`), and `3` sample rows per `Source`. Build DuckDB views `v_entries`, `v_entities`, and `v_control_norms`.
- **Forbidden:** Flagging fraud or reading bulk rows.
- **Hard Exit Gate:**
  1. `v_entries` count equals `COUNT(DISTINCT "Entry number")` and `0` entries have `SUM(Debit) != SUM(Credit)`.
  2. Report exact **regex entity-extraction coverage % per `Source`**, explicitly printing every unparsed/residual `Memo` template (so unusual memos like `"per agreement"` or `"relocation allowance"` are surfaced immediately rather than silently dropped).

### Stage 2: The Hunter *(Exhaustive 4-Level Abstraction SQL — High Recall)*
- **Allowed Actions:** Aggregate SQL (`GROUP BY`, window functions, percentiles, anti-joins) over `v_entries`, `v_entities`, and `v_control_norms` (`<= 50` rows returned per query). Register candidate anomalies into the structured Hypothesis Ledger.
- **Hard Exit Gate:** Every `Source` in the ledger and all four levels (`L1`, `L2`, `L3`, `L4`) + Account Triage must have executed verification queries recorded in the Hypothesis Ledger before advancing.

### Stage 3: The Skeptic *(Adversarial Chain-Check Falsification — High Precision)*
- **Allowed Actions:** Assume every `CANDIDATE` anomaly is an **innocent accounting artifact** until proven otherwise. Run 4 mandatory SQL chain checks per candidate:
  1. **Opening Rollover Check:** Tie early-period unmatched settlements against `01/01` opening balance lines (`AP`, `AR`, `Accrued`, `Payroll Bank`, `Tax Payable`).
  2. **Self-Correction / Reversal Check:** Check for offsetting `'Void duplicate'`, `'Correction of keying error'`, `'CN-'` credit notes, or next-month `'Reversal of GJ-'`.
  3. **Cross-Module Role Check:** Query the flagged `employee_id` / `counterparty` across **all other `Source`s** (e.g., checking whether a January `Payroll` spike belongs to an `SR` Sales Rep earning annual commission on `Sales`).
  4. **Fulfillment & Subledger Footprint Check:** Check whether a counterparty has legitimate `AP` bills, `DN-` shipments, `RCPT-` cash receipts, normal cross-tier volume, and corporate entity suffixes (`Inc`/`LLC`/`Ltd`/`Corp`/`Co`).
- **Hard Exit Gate:** Every candidate in the Hypothesis Ledger must transition to either `FALSIFIED` (with SQL evidence) or `SURVIVED` (with failed-falsification proof).

### Stage 4: The Investigator *(Connected-Case Synthesis & Deep Row Study)*
- **Allowed Actions:** Merge `SURVIVED` hypotheses sharing an `Actor`, `Approver`, or `Counterparty` into unified **Cases**. Unlock `inspect_entry_chain()` to read exact raw ledger lines for each surviving case, verify intent end-to-end, and produce the final forensic audit report:
  - **Potentially Fraudulent GL Accounts** (ranked by corrupted dollar volume and risk mechanism).
  - **Confirmed Fraud Cases** (Level `L1`–`L4` classification, scheme mechanics, internal control bypassed, actors & counterparties, exact dollar exposure, and `Entry number` / `Line ID` citations).
  - **Falsified / Resolved Operational Items** (audit trail of anomalies investigated and cleared, e.g., voided duplicate AP bills, opening rollovers, sales commissions).
