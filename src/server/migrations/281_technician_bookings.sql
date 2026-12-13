-- 技师管理登记的预约与前台共用 bookings、时段锁与操作编号。登记内容只用于预约跟进，不产生收款或提成。
ALTER TABLE bookings ADD COLUMN technician_booking jsonb;
ALTER TABLE bookings ADD CONSTRAINT bookings_technician_details CHECK (
  technician_booking IS NULL OR (
    kind = 'technician' AND technician_id IS NOT NULL AND btrim(guest_name) <> '' AND guest_phone <> ''
    AND jsonb_typeof(technician_booking) = 'object'
    AND coalesce(technician_booking->>'type', '') IN ('in_store', 'outside', 'invitation')
    AND coalesce(technician_booking->>'followUp', '') IN ('payment', 'acceptance', 'confirmation')
    AND coalesce(technician_booking->>'tagCode', '') ~ '^([A-Z]{0,2}[0-9]{1,5})?$'
    AND coalesce(technician_booking->>'tier', '') IN ('', 'standard', 'professional', 'premium')
    AND char_length(technician_booking->>'referrer') <= 32
  )
);

-- 053 的匿名约束要求技师预约必选项目。仅新入口允许先锁定一位技师，到店派钟时再选项目。
DO $$
DECLARE item_check name;
BEGIN
  SELECT conname INTO STRICT item_check FROM pg_constraint
   WHERE conrelid = 'bookings'::regclass AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%kind%technician%item_id IS NOT NULL%space_id IS NULL%room_type_id IS NULL%';
  EXECUTE format('ALTER TABLE bookings DROP CONSTRAINT %I', item_check);
  ALTER TABLE bookings ADD CONSTRAINT bookings_technician_target CHECK (
    kind <> 'technician' OR ((item_id IS NOT NULL OR technician_booking IS NOT NULL) AND space_id IS NULL AND room_type_id IS NULL)
  );
END $$;
