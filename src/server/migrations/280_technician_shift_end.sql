-- 技师队列的营业日会在凌晨切换，排班按门店自然日开始，两者分开记。
-- 原有牌的班次按 business_date 判定。空值不改变未开启规则的行为。
ALTER TABLE technician_status
  ADD COLUMN duty_date date,
  ADD COLUMN shift_result text CHECK (shift_result IN ('off', 'retained'));
