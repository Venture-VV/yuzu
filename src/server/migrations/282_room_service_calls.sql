-- 包房呼叫按操作编号去重，只有明确的人工关闭才写关闭时间和经办人。
CREATE TABLE room_service_calls (
  id bigserial PRIMARY KEY,
  store_id bigint NOT NULL DEFAULT yuzu_store() REFERENCES stores(id),
  space_id bigint NOT NULL REFERENCES spaces(id),
  room_code text NOT NULL,
  client_key uuid NOT NULL,
  called_by bigint NOT NULL REFERENCES staff(id),
  called_at timestamptz NOT NULL DEFAULT now(),
  closed_by bigint REFERENCES staff(id),
  closed_at timestamptz,
  UNIQUE (store_id, client_key),
  CHECK ((closed_at IS NULL) = (closed_by IS NULL))
);
CREATE INDEX room_service_calls_open ON room_service_calls(store_id, id) WHERE closed_at IS NULL;

-- 同一事务的同类通知由 PostgreSQL 合并，事务回滚则没有通知。终端只收到刷新信号。
CREATE FUNCTION notify_technician_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  shop bigint;
BEGIN
  IF TG_TABLE_NAME = 'technician_events' THEN
    SELECT store_id INTO shop FROM technicians WHERE id = NEW.technician_id;
  ELSE
    shop := NEW.store_id;
  END IF;
  IF shop IS NOT NULL THEN
    PERFORM pg_notify('yuzu_technician_change', shop::text || ':' || TG_ARGV[0]);
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER notify_room_service AFTER INSERT OR UPDATE OF closed_at ON room_service_calls
  FOR EACH ROW EXECUTE FUNCTION notify_technician_change('calls');
CREATE TRIGGER notify_clock_event AFTER INSERT ON technician_events
  FOR EACH ROW EXECUTE FUNCTION notify_technician_change('clock');
CREATE TRIGGER notify_technician_roster AFTER INSERT OR UPDATE ON technicians
  FOR EACH ROW EXECUTE FUNCTION notify_technician_change('roster');
CREATE TRIGGER notify_technician_group AFTER INSERT OR UPDATE ON technician_groups
  FOR EACH ROW EXECUTE FUNCTION notify_technician_change('roster');
