-- 013: Per-company sales playbook
--
-- The company-playbook skill is built from these settings, so they live in the
-- same row-level-security-protected table as the other company settings. They
-- are plain text written by a company admin: the server renders them into the
-- skill as quoted data under a fixed template, never as instructions.
--
-- Length limits are enforced here as well as in the tool's input schema, so a
-- value can never be stored beyond what the skill can safely show.

alter table company_settings
  add column sales_target text not null default ''
    check (char_length(sales_target) <= 300),
  add column product_terms text not null default ''
    check (char_length(product_terms) <= 2000),
  add column sign_off_steps text not null default ''
    check (char_length(sign_off_steps) <= 2000);

-- Give the demo company a filled-in playbook so the skill has something to
-- show out of the box.
update company_settings
set sales_target = 'PKR 5,000,000 per month',
    product_terms = 'Bulk orders over 50 units get 10% off. Perishable goods (dairy, bakery) are non-returnable after 7 days. Credit terms are 30 days for established customers.',
    sign_off_steps = 'Orders above PKR 100,000 need a manager''s approval. Discounts above 15% need the director''s written approval. New customers pay upfront.'
where org_id = 'demo-company';
