-- Up Migration

alter table prices
  drop constraint prices_pricing_check,
  add constraint prices_pricing_check
    check (pricing ->> 'model' in ('flat', 'per_unit', 'graduated', 'volume'));
